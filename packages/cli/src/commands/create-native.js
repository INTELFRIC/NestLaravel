import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appCommand, BACKENDS } from '../backends.js';
import { run } from '../exec.js';
import { editFile, ensureDir, render, writeIfAbsent } from '../fsx.js';
import { setEnv } from '../secrets.js';
import { CliError, log } from '../ui.js';
import { RUNTIME } from '../versions.js';

/**
 * The Rust / Go half of `nestlaravel create`. The app itself comes from the official installer
 * (`laravel new --rust|--go`), so it is always the current Laravel starter; this only wires it into the workspace.
 */

/** DATABASE_URL for the app on the host, or inside Docker when `host` is a compose service name. */
export function databaseUrl(backend, db, { host = '127.0.0.1', port, password }) {
  if (db === 'sqlite') {
    return backend === 'rust' ? 'sqlite://storage/app/database.sqlite?mode=rwc' : 'sqlite:storage/database.sqlite';
  }
  const scheme = db === 'mysql' ? 'mysql' : 'postgres';
  return `${scheme}://app:${password}@${host}:${port}/app`;
}

export function appEnv(backend, text, { db, dbPort, dbPassword, redisPassword }) {
  let env = setEnv(text, 'APP_NAME', 'gateway');
  // Rust selects the connection by name; Go reads the scheme of DATABASE_URL.
  if (backend === 'rust') env = setEnv(env, 'DB_CONNECTION', db === 'pgsql' ? 'postgres' : db);
  env = setEnv(env, 'DATABASE_URL', databaseUrl(backend, db, { port: dbPort, password: dbPassword }));
  return setEnv(env, 'REDIS_URL', `redis://:${redisPassword}@127.0.0.1:6379`);
}

/** The starters ship with the Postgres driver; SQLite and MySQL swap it in code. */
function selectDriver(backend, api, db) {
  if (db === 'pgsql') return false;
  const changed =
    backend === 'rust'
      ? editFile(join(api, 'Cargo.toml'), (t) => t.replace('"database-postgres"', `"database-${db}"`))
      : editFile(join(api, 'bootstrap', 'app.go'), (t) =>
          t.replace('go.laravel.com/db/postgres', `go.laravel.com/db/${db}`).replace('postgres.Driver', `${db}.Driver`),
        );
  if (!changed) {
    throw new CliError(
      `The Laravel ${BACKENDS[backend].label} starter changed and the ${db} driver could not be selected automatically.\n` +
        `  See https://laravel.com/${backend}/docs/installation, or create the project with --db pgsql.`,
    );
  }
  return true;
}

export function projectJson(backend) {
  const target = (command, cwd = 'apps/api') => ({ executor: 'nx:run-commands', options: { command, cwd } });
  const migrate = appCommand(backend, ['migrate']).flat().join(' ');
  return {
    name: 'api',
    $schema: '../../node_modules/nx/schemas/project-schema.json',
    projectType: 'application',
    sourceRoot: 'apps/api',
    tags: ['type:api', `stack:${backend}`],
    targets: {
      // The starter's own "dev" script: server (port 8000), queue worker and Vite with reload.
      serve: target('npm run dev'),
      // Tests need the database server, so a cached pass would be misleading.
      test: { ...target(backend === 'rust' ? 'cargo test' : 'go test ./...'), cache: false },
      lint: target(backend === 'rust' ? 'cargo clippy --all-targets -- -D warnings' : 'go vet ./...'),
      migrate: target(migrate),
      build: { ...target('docker compose build app', '.'), cache: false },
    },
  };
}

/** Production-style stack. The database matches the driver compiled into the app. */
export function composeFile(backend, db) {
  const binary = backend === 'rust' ? '/srv/app/api' : '/srv/app/app';
  const databaseLine = {
    pgsql:
      '      DATABASE_URL: postgres://${POSTGRES_USER:-app}:${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}@postgres:5432/${POSTGRES_DB:-app}',
    mysql: '      DATABASE_URL: ${DATABASE_URL:?Set DATABASE_URL (mysql://user:password@host:3306/database) in .env}',
    sqlite: `      DATABASE_URL: ${databaseUrl(backend, 'sqlite', {})}`,
  }[db];
  const storage = db === 'sqlite' ? '\n  volumes:\n    - app_storage:/srv/app/storage' : '';
  const dependsOn = `${db === 'pgsql' ? '\n    postgres:\n      condition: service_healthy' : ''}
    redis:
      condition: service_healthy`;

  return `# NestLaravel stack: Laravel ${BACKENDS[backend].label} gateway + infrastructure.
#
#   docker compose up -d --build     (APP_KEY comes from apps/api/.env)
include:
  - docker-compose.infra.yml

name: \${COMPOSE_PROJECT_NAME:-nestlaravel}

x-app: &app
  image: \${REGISTRY:-nestlaravel}/gateway:\${IMAGE_TAG:-dev}
  build:
    context: .
    dockerfile: infrastructure/docker/${backend}.Dockerfile
  env_file:
    - path: ./apps/api/.env
      required: false
  environment: &app-env
      APP_ENV: production
      APP_DEBUG: "false"
      # Only this host (and its subdomains) is answered in production. Set your public URL.
      APP_URL: \${APP_URL:-http://localhost:8000}
      SERVER_HOST: 0.0.0.0
      SERVER_PORT: 8000
${databaseLine}
      REDIS_URL: redis://:\${REDIS_PASSWORD}@redis:6379
      # @nestlaravel:gateway-env (per-service signing secrets are appended here)${storage}
  networks: [internal]
  restart: unless-stopped
  stop_grace_period: 40s
  depends_on:${dependsOn}

services:
  app:
    <<: *app
    command: ["sh", "-c", "${binary} migrate --force && exec ${binary}"]
    ports:
      - "127.0.0.1:\${APP_PORT:-8000}:8000"   # put a TLS-terminating reverse proxy in front

  worker:
    <<: *app
    command: ["${binary}", "queue:work"]
    healthcheck:
      disable: true

  scheduler:
    <<: *app
    command: ["sh", "-c", "while true; do ${binary} schedule:run; sleep 60; done"]
    healthcheck:
      disable: true

  # ---- INTERNAL: microservices (added by "nestlaravel generate service") ----
  # @nestlaravel:services
${db === 'sqlite' ? '\nvolumes:\n  app_storage:\n' : ''}`;
}

/** Postgres + Redis only: the Rust and Go gateways do not use the Kafka kit. */
export function infraCompose(phpInfra, db) {
  const without = (text, name) => text.replace(new RegExp(`^  ${name}:\\n(?:(?:    .*)?\\n)+`, 'm'), '');
  let out = phpInfra.replace(/\r\n/g, '\n');
  for (const name of ['kafka-ui', 'kafka', ...(db === 'pgsql' ? [] : ['postgres'])]) out = without(out, name);
  out = out.replace(/^  kafka_data:\n/m, '');
  if (db !== 'pgsql') out = out.replace(/^  postgres_data:\n/m, '');
  return out
    .replace('Postgres, Redis, Kafka (KRaft — no ZooKeeper).', db === 'pgsql' ? 'Postgres, Redis.' : 'Redis.')
    .replace(/^# Development-grade[\s\S]*?\n(?=\n)/m, '# Development-grade single-node setup. Ports are published on 127.0.0.1 only.\n');
}

export function ciWorkflow(template, backend, db) {
  const services = {
    pgsql: `    services:
      postgres:
        image: postgres:16-alpine
        env: { POSTGRES_USER: app, POSTGRES_PASSWORD: password, POSTGRES_DB: app }
        ports: ['5432:5432']
        options: --health-cmd "pg_isready -U app" --health-interval 5s --health-retries 10
`,
    mysql: `    services:
      mysql:
        image: mysql:8.4
        env: { MYSQL_ROOT_PASSWORD: password, MYSQL_DATABASE: app }
        ports: ['3306:3306']
        options: --health-cmd "mysqladmin ping -ppassword" --health-interval 5s --health-retries 20
`,
    sqlite: '',
  };
  const url =
    db === 'pgsql'
      ? 'postgres://app:password@127.0.0.1:5432/app'
      : db === 'mysql'
        ? 'mysql://root:password@127.0.0.1:3306/app'
        : databaseUrl(backend, 'sqlite', {});
  return render(template, { services: services[db], databaseUrl: url, connection: db === 'pgsql' ? 'postgres' : db });
}

/** Scaffold apps/api with the official installer and wire it into the workspace. */
export async function scaffoldNative(root, { backend, db, dbPort, dbPassword, redisPassword, templates, vars, skipValidate }) {
  const files = join(templates, 'project-files', 'backends');
  const api = join(root, 'apps', 'api');

  log.step(`Creating apps/api with "laravel new api --${backend}" (compiles the app; the first run takes a few minutes)`);
  ensureDir(join(root, 'apps'));
  await run('laravel', ['new', 'api', `--${backend}`], { cwd: join(root, 'apps') });
  if (!existsSync(join(api, '.env'))) {
    throw new CliError(`"laravel new api --${backend}" did not create apps/api. See its output above.`);
  }
  // The workspace has one CI workflow at its root; GitHub ignores nested ones.
  rmSync(join(api, '.github'), { recursive: true, force: true });

  if (selectDriver(backend, api, db) && backend === 'go') await run('go', ['mod', 'tidy'], { cwd: api });

  editFile(join(api, '.env'), (t) => appEnv(backend, t, { db, dbPort, dbPassword, redisPassword }));
  if (db === 'sqlite') {
    writeIfAbsent(join(api, 'storage', backend === 'rust' ? join('app', 'database.sqlite') : 'database.sqlite'), '');
  }

  const read = (path) => readFileSync(path, 'utf8');
  writeFileSync(join(api, 'project.json'), `${JSON.stringify(projectJson(backend), null, 2)}\n`);
  ensureDir(join(root, 'infrastructure', 'docker'));
  writeFileSync(join(root, 'infrastructure', 'docker', `${backend}.Dockerfile`), read(join(files, `${backend}.Dockerfile`)));
  writeFileSync(join(root, '.dockerignore'), read(join(files, 'dockerignore')));
  writeFileSync(join(root, 'docker-compose.yml'), composeFile(backend, db));
  writeFileSync(
    join(root, 'docker-compose.infra.yml'),
    infraCompose(read(join(templates, 'workspace', 'docker-compose.infra.yml')), db),
  );
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), ciWorkflow(read(join(files, `ci-${backend}.yml.tpl`)), backend, db));
  writeFileSync(
    join(root, 'README.md'),
    render(read(join(files, 'README.md.tpl')), { ...vars, backend, label: BACKENDS[backend].label, node: RUNTIME.node.native }),
  );

  if (!skipValidate) {
    log.step('Validating the new workspace');
    // Tests need a running database, so creation only checks that the app compiles.
    await run(...(backend === 'rust' ? ['cargo', ['check', '--all-targets']] : ['go', ['vet', './...']]), { cwd: api });
  }
}
