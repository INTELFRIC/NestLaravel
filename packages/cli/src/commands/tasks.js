import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { parseArgs } from '../args.js';
import { appCommand, backendOf, isNative } from '../backends.js';
import { capture, nx, run } from '../exec.js';
import { c, CliError, log } from '../ui.js';
import { COMPOSE_FILE } from '../generators/platform.js';
import { ensureServiceDatabases } from '../generators/native-service.js';
import { getEnv } from '../secrets.js';
import { readManifest, requireWorkspace } from '../workspace.js';

/** Projects (name, tags, directory) that define `target`, in declaration order (reads project.json, no Nx needed). */
export function projectsWithDetails(root, target) {
  const found = [];
  const apps = join(root, 'apps');
  if (!existsSync(apps)) return found;
  for (const entry of readdirSync(apps, { withFileTypes: true })) {
    const file = join(apps, entry.name, 'project.json');
    if (!entry.isDirectory() || !existsSync(file)) continue;
    try {
      const json = JSON.parse(readFileSync(file, 'utf8'));
      if (json.targets?.[target]) found.push({ name: json.name ?? entry.name, tags: json.tags ?? [], dir: join(apps, entry.name) });
    } catch {
      /* ignore malformed project.json — Nx will report it */
    }
  }
  return found;
}

const projectsWith = (root, target) => projectsWithDetails(root, target).map((p) => p.name);

/**
 * Which `serve` projects `dev` should start. Web/mobile clients need their own toolchain, so a client that cannot
 * run yet is skipped with the exact fix instead of crashing the whole `nx run-many`.
 */
export function planServe(root, { hasFlutter = () => capture('flutter', ['--version']) != null } = {}) {
  const serve = [];
  const skipped = [];
  let flutterOk;
  for (const p of projectsWithDetails(root, 'serve')) {
    if (p.tags.includes('stack:flutter')) {
      flutterOk ??= hasFlutter();
      if (!flutterOk) { skipped.push({ name: p.name, reason: 'Flutter SDK not found (https://docs.flutter.dev/get-started/install)' }); continue; }
    }
    if (p.tags.includes('stack:next') && !existsSync(join(root, 'node_modules', 'next')) && !existsSync(join(p.dir, 'node_modules', 'next'))) {
      skipped.push({ name: p.name, reason: 'dependencies missing — run: npm install' });
      continue;
    }
    serve.push(p.name);
  }
  return { serve, skipped };
}

/** Clients the manifest says were scaffolded but whose folder is gone. */
export function missingClients(root) {
  try {
    return (readManifest(root).clients ?? []).filter((x) => !existsSync(join(root, 'apps', x.name))).map((x) => x.name);
  } catch {
    return [];
  }
}

/** What the gateway's own `apps/api/.env` selects, so `dev` can prepare exactly that database (null: no gateway env). */
export function gatewayDbConfig(root) {
  const file = join(root, 'apps', 'api', '.env');
  if (!existsSync(file)) return null;
  const env = readFileSync(file, 'utf8');
  // Laravel Rust and Go are configured by one DATABASE_URL.
  const url = getEnv(env, 'DATABASE_URL');
  if (url && isNative(backendOf(root))) return fromDatabaseUrl(root, url);
  const driver = getEnv(env, 'DB_CONNECTION') || 'sqlite';
  return {
    driver,
    host: getEnv(env, 'DB_HOST') || '127.0.0.1',
    port: Number(getEnv(env, 'DB_PORT')) || (driver === 'mysql' ? 3306 : 5432),
    database: getEnv(env, 'DB_DATABASE') || 'app',
    username: getEnv(env, 'DB_USERNAME') || 'app',
    password: getEnv(env, 'DB_PASSWORD') || '',
    sqliteFile: join(root, 'apps', 'api', 'database', 'database.sqlite'),
  };
}

function fromDatabaseUrl(root, url) {
  if (url.startsWith('sqlite:')) {
    const path = url.replace(/^sqlite:(\/\/)?/, '').split('?')[0];
    return { driver: 'sqlite', sqliteFile: join(root, 'apps', 'api', path) };
  }
  const u = new URL(url);
  const driver = u.protocol === 'mysql:' || u.protocol === 'mariadb:' ? 'mysql' : 'pgsql';
  return {
    driver,
    host: u.hostname,
    port: Number(u.port) || (driver === 'mysql' ? 3306 : 5432),
    database: u.pathname.slice(1),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

function canConnect(host, port, timeout = 1000) {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const finish = (ok) => { socket.destroy(); done(ok); };
    socket.setTimeout(timeout, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function waitForPort(host, port, seconds = 30) {
  for (let i = 0; i < seconds; i++) {
    if (await canConnect(host, port)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/**
 * Postgres applies POSTGRES_PASSWORD only when its data volume is first created. A volume left by an earlier project
 * of the same name keeps the old password, and migrating then dies with an opaque "password authentication failed".
 * Probe the project's own container with the gateway's credentials and explain the fix instead.
 */
async function assertPostgresCredentials(root, db) {
  if (!db.password || !existsSync(join(root, 'docker-compose.infra.yml'))) return;
  const probe = await run(
    'docker',
    ['compose', '-f', 'docker-compose.infra.yml', 'exec', '-T', '-e', 'PGPASSWORD', 'postgres', 'psql', '-h', 'postgres', '-U', db.username, '-d', db.database, '-tAc', 'select 1'],
    { cwd: root, env: { PGPASSWORD: db.password }, silent: true, allowFailure: true },
  );
  if (probe.code === 0 || !/password authentication failed/i.test(`${probe.stderr}${probe.stdout}`)) return;
  const project = (() => { try { return readManifest(root).name; } catch { return root.split(/[\/]/).pop(); } })();
  throw new CliError(
    `The project's Postgres rejected the DB_PASSWORD in apps/api/.env: its data volume was created earlier with a different password.
` +
      `  If that data can go, recreate it and re-run dev:
` +
      `    docker compose -f docker-compose.infra.yml down -v
` +
      `    npx nestlaravel dev
` +
      `  Otherwise set DB_PASSWORD in apps/api/.env to the password that volume was created with (project "${project}").`,
  );
}

/**
 * Make the database the gateway will actually use ready before it is served: create the SQLite file, wait for
 * Postgres/MySQL, then run (idempotent) migrations and the role seeder. Without this a fresh project answers 500
 * ("no such table: sessions") on its first request, whichever database apps/api/.env selects.
 */
export async function prepareGatewayDatabase(root) {
  const db = gatewayDbConfig(root);
  const api = join(root, 'apps', 'api');
  const backend = backendOf(root);
  if (!db || (!isNative(backend) && !existsSync(join(api, 'vendor')))) return;

  try {
    const declared = readManifest(root).database;
    if (declared && declared !== db.driver) {
      log.warn(`nestlaravel.json says ${declared} but apps/api/.env selects ${db.driver}; using ${db.driver} (edit DB_CONNECTION in apps/api/.env to change).`);
    }
  } catch { /* manifest problems are reported elsewhere */ }

  if (db.driver === 'sqlite') {
    if (!existsSync(db.sqliteFile)) {
      mkdirSync(dirname(db.sqliteFile), { recursive: true });
      writeFileSync(db.sqliteFile, '');
    }
  } else if (!(await waitForPort(db.host, db.port))) {
    log.warn(`Gateway database (${db.driver}) is not reachable on ${db.host}:${db.port}; skipping migrations. Start it (or Docker) and re-run dev.`);
    return;
  }

  if (db.driver === 'pgsql') await assertPostgresCredentials(root, db);

  log.step(`Preparing the gateway database (${db.driver})`);
  if (isNative(backend)) {
    return void (await run(...appCommand(backend, ['migrate', '--force']), { cwd: api }));
  }
  await run('php', ['artisan', 'migrate', '--force', '--no-interaction'], { cwd: api });
  await run('php', ['artisan', 'db:seed', '--class=Database\\Seeders\\RolePermissionSeeder', '--force'], { cwd: api });
}

function assertInstalled(root) {
  if (!existsSync(join(root, 'node_modules', '.bin'))) {
    throw new CliError('Node dependencies are not installed. Run: npm install');
  }
}

async function runTarget(target, argv, { defaultArgs = [] } = {}) {
  const { flags, rest } = parseArgs(argv, { boolean: ['affected', 'skip-nx-cache'] });
  const root = requireWorkspace();
  assertInstalled(root);

  const projects = projectsWith(root, target);
  if (projects.length === 0) throw new CliError(`No project defines a "${target}" target.`);

  const args = flags.affected
    ? ['affected', '-t', target]
    : ['run-many', '-t', target];
  if (flags.project) args.push('-p', String(flags.project));
  if (flags['skip-nx-cache']) args.push('--skip-nx-cache');
  args.push(...defaultArgs, ...rest);

  log.step(`nx ${args.join(' ')}`);
  await nx(args, { cwd: root });
}

export const test = (argv) => runTarget('test', argv);
export const lint = (argv) => runTarget('lint', argv);

export async function build(argv) {
  const { flags } = parseArgs(argv, { boolean: ['affected'] });
  // Image naming for infrastructure/scripts/docker-build.mjs
  if (flags.tag) process.env.IMAGE_TAG = String(flags.tag);
  if (flags.registry) process.env.REGISTRY = String(flags.registry);
  if (!capture('docker', ['--version'])) {
    throw new CliError('Docker is required to build production images (https://docs.docker.com/get-docker/).');
  }
  const stripped = argv.filter((a, i, all) => !/^--(tag|registry)(=|$)/.test(a) && !/^--(tag|registry)$/.test(all[i - 1] ?? ''));
  await runTarget('build', stripped);
}

/**
 * nestlaravel dev — start shared infrastructure (Kafka/Postgres/Redis in Docker) and serve every app.
 */
export async function dev(argv) {
  const { flags } = parseArgs(argv, { boolean: ['infra', 'docker', 'help'] });
  const root = requireWorkspace();

  // Full containerised stack (real Kafka via ext-rdkafka inside the images).
  if (flags.docker) {
    log.step('Starting the full stack in Docker (gateway + services + infra)');
    if (existsSync(join(root, COMPOSE_FILE))) {
      await run('docker', ['compose', '-f', COMPOSE_FILE, 'up', '-d', '--build', '--wait'], { cwd: root });
    }
    return void (await run('docker', ['compose', 'up', '--build'], { cwd: root }));
  }

  assertInstalled(root);

  const wantInfra = flags.infra !== false;
  if (wantInfra) {
    if (!capture('docker', ['--version'])) {
      log.warn('Docker not found — skipping Kafka/Postgres/Redis. Apps run with the log/null Kafka driver. (Use --no-infra to silence this.)');
    } else if (!capture('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 8000 })) {
      log.warn('Docker daemon is not running — skipping infrastructure. Start Docker Desktop or use --no-infra.');
    } else {
      if (!existsSync(join(root, '.env'))) {
        throw new CliError('Missing .env in the workspace root (holds POSTGRES_PASSWORD / REDIS_PASSWORD). Re-create it from .env.example.');
      }
      log.step(isNative(backendOf(root)) ? 'Starting infrastructure (database and Redis)' : 'Starting infrastructure (Postgres, Redis, Kafka KRaft)');
      await run('docker', ['compose', '-f', 'docker-compose.infra.yml', 'up', '-d', '--wait'], { cwd: root });
      log.ok('Infrastructure is healthy');
      await ensureServiceDatabases(root);
      if (existsSync(join(root, COMPOSE_FILE))) {
        log.step('Starting platform services (the first build takes a few minutes)');
        await run('docker', ['compose', '-f', COMPOSE_FILE, 'up', '-d', '--build', '--wait'], { cwd: root });
      }
    }
  }

  await prepareGatewayDatabase(root);

  const { serve: projects, skipped } = planServe(root);
  for (const s of skipped) log.warn(`Not starting ${s.name}: ${s.reason}`);
  for (const name of missingClients(root)) log.warn(`${name} is recorded in nestlaravel.json but apps/${name} is missing.`);
  try {
    if (readManifest(root).portals && !existsSync(join(root, 'apps', 'customer-portal'))) {
      log.warn('nestlaravel.json lists portals but apps/customer-portal is missing — run: nestlaravel add portals');
    }
  } catch { /* manifest problems are reported elsewhere */ }
  if (projects.length === 0) throw new CliError('No project can be served: none defines a "serve" target (or all were skipped, see above).');
  log.step(`Serving: ${projects.join(', ')}`);
  log.info(c.dim('Ctrl+C stops the apps (infrastructure keeps running; stop it with: docker compose -f docker-compose.infra.yml down)'));
  const exclude = skipped.map((x) => x.name);
  await nx(['run-many', '-t', 'serve', `--parallel=${projects.length}`, '--outputStyle=stream', ...(exclude.length ? [`--exclude=${exclude.join(',')}`] : [])], { cwd: root });
}
