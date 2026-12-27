import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, capture } from '../exec.js';
import { copyTree, editFile, ensureDir, listFiles, templatesDir, writeIfAbsent } from '../fsx.js';
import { getEnv, secret, setEnv } from '../secrets.js';
import { c, CliError, log } from '../ui.js';
import { compareVersions } from '../doctor.js';
import { RUNTIME } from '../versions.js';
import { readManifest, toEnvName, validateName, writeManifest } from '../workspace.js';
import { gatewayDbPort, wireGatewayEnv, writePostgresInit } from './service.js';

/** `nestlaravel generate service <name> --lang go`: a Go microservice behind the PHP gateway. */

/** Next free port after every "--port=N" already used by an app (PHP and Go services alike). */
export function nextServicePort(root) {
  let max = 8000;
  const apps = join(root, 'apps');
  for (const entry of existsSync(apps) ? readdirSync(apps) : []) {
    const file = join(apps, entry, 'project.json');
    const match = existsSync(file) && readFileSync(file, 'utf8').match(/--port=(\d+)/);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

/** Add the proxy entry to apps/api/config/gateway.php, as make:microservice does for PHP services. */
export function registerInGateway(config, { name, env, port }) {
  if (config.includes(`'${name}' => [`)) return config;
  const entry = `
        '${name}' => [
            'enabled' => (bool) env('GATEWAY_${env}_ENABLED', false),
            'prefix' => '${name}',
            'base_url' => env('${env}_SERVICE_URL', 'http://127.0.0.1:${port}'),
            'timeout' => (float) env('GATEWAY_${env}_TIMEOUT', 10),
            'secret' => env('${env}_SERVICE_SECRET', ''),
            'public' => false,
            'forward_auth' => false,
        ],
`;
  const updated = config.replace(/(\r?\n {4}\],\r?\n\r?\n {4}'default_timeout')/, (end) => `${entry}${end}`);
  if (updated === config) throw new CliError(`Could not register "${name}" in apps/api/config/gateway.php: add it under 'services' by hand.`);
  return updated;
}

export function projectJson(dir, port) {
  const target = (command, cwd = `apps/${dir}`) => ({ executor: 'nx:run-commands', options: { command, cwd } });
  return {
    name: dir,
    $schema: '../../node_modules/nx/schemas/project-schema.json',
    projectType: 'application',
    tags: ['type:microservice', 'stack:go-service'],
    targets: {
      serve: target(`go run . serve --port=${port}`),
      outbox: target('go run . outbox'),
      consume: target('go run . consume'),
      test: { ...target('go test ./...'), cache: false },
      lint: target('go vet ./...'),
      migrate: target('go run . migrate'),
      build: { ...target(`docker compose build ${dir}`, '.'), cache: false },
    },
  };
}

export function composeBlock({ name, dir, env }) {
  const db = name.replace(/-/g, '_');
  const service = (suffix, command, extra = '') => `  ${dir}${suffix}:
    image: \${REGISTRY:-nestlaravel}/${dir}:\${IMAGE_TAG:-dev}
    build:
      context: .
      dockerfile: infrastructure/docker/go-service.Dockerfile
      args:
        APP_DIR: apps/${dir}
    command: ${command}
    env_file:
      - path: ./apps/${dir}/.env
        required: false
    environment:
      APP_ENV: production
      APP_NAME: ${dir}
      DATABASE_URL: postgres://${db}:\${${env}_DB_PASSWORD:?Set ${env}_DB_PASSWORD in .env}@postgres:5432/${db}
      INTERNAL_SERVICE_SECRET: \${${env}_SERVICE_SECRET:?Set ${env}_SERVICE_SECRET in .env}
      KAFKA_ENABLED: "true"
      KAFKA_BROKERS: kafka:29092
      KAFKA_SECURITY_PROTOCOL: \${KAFKA_SECURITY_PROTOCOL:-plaintext}
      KAFKA_GROUP_ID: ${dir}
      KAFKA_TOPIC_DEFAULT: ${name}.events
    networks: [internal]
    restart: unless-stopped
    stop_grace_period: 40s
    depends_on:
      postgres:
        condition: service_healthy
      kafka:
        condition: service_healthy
${extra}`;
  const web = service(
    '',
    '["sh", "-c", "/app/service migrate && exec /app/service serve --host=0.0.0.0 --port=80"]',
    `    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1/up"]
      interval: 10s
      retries: 12
    # INTERNAL: intentionally no "ports:" — only the gateway may reach this service.
`,
  );
  return `${web}
${service('-outbox', '["/app/service", "outbox"]')}
${service('-consumer', '["/app/service", "consume"]')}
`;
}

/**
 * Postgres runs its init scripts only when the volume is first created, so a service added later needs its role
 * and database created here. Idempotent; does nothing when the project's Postgres container is not running.
 */
export async function ensureGoDatabases(root) {
  const services = readManifest(root).goServices ?? [];
  if (!services.length) return;
  const compose = ['compose', '-f', 'docker-compose.infra.yml'];
  if (!capture('docker', [...compose, 'ps', '-q', '--status', 'running', 'postgres'], { cwd: root })) return;
  const rootEnv = readFileSync(join(root, '.env'), 'utf8');
  const admin = getEnv(rootEnv, 'POSTGRES_USER') || 'app';
  const psql = async (sql) =>
    (await run('docker', [...compose, 'exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', admin, '-d', getEnv(rootEnv, 'POSTGRES_DB') || 'app', '-tAc', sql], { cwd: root, silent: true })).stdout.trim();

  for (const name of services) {
    const db = name.replace(/-/g, '_');
    const password = getEnv(rootEnv, `${toEnvName(name)}_DB_PASSWORD`);
    if (!password || !/^[0-9a-f]+$/.test(password)) continue; // hand-edited: leave the role to its owner
    if (!(await psql(`SELECT 1 FROM pg_roles WHERE rolname = '${db}'`))) await psql(`CREATE ROLE ${db} LOGIN PASSWORD '${password}'`);
    if (!(await psql(`SELECT 1 FROM pg_database WHERE datname = '${db}'`))) await psql(`CREATE DATABASE ${db} OWNER ${db}`);
  }
}

export async function generateGoService(root, rawName, flags) {
  const name = validateName(rawName, { kind: 'service name' });
  const dir = `${name}-service`;
  const appDir = join(root, 'apps', dir);
  const gatewayConfig = join(root, 'apps', 'api', 'config', 'gateway.php');
  const manifest = readManifest(root);
  const env = toEnvName(name);

  if (manifest.database !== 'pgsql') throw new CliError('Go services need Postgres. This workspace was created with another --db.');
  if (existsSync(appDir)) throw new CliError(`apps/${dir} already exists.`);
  if (!existsSync(gatewayConfig)) throw new CliError('apps/api/config/gateway.php not found.');
  const goVersion = capture('go', ['version'])?.match(/go(\d+\.\d+(\.\d+)?)/)?.[1];
  if (!goVersion || compareVersions(goVersion, RUNTIME.go.min) < 0) {
    throw new CliError(`Go ${RUNTIME.go.min}+ is required (found ${goVersion ?? 'none'}): https://go.dev/dl`);
  }
  const port = flags.port ? Number(flags.port) : nextServicePort(root);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new CliError('--port must be an integer between 1024 and 65535.');
  // Computed first: if the gateway file cannot be patched, nothing is written.
  const gateway = registerInGateway(readFileSync(gatewayConfig, 'utf8'), { name, env, port });

  log.step(`Generating Go service ${c.cyan(dir)}`);
  copyTree(join(templatesDir(), 'addons', 'go-service'), appDir);
  for (const file of listFiles(appDir).filter((f) => /\.(go|md)$/.test(f))) {
    editFile(file, (t) => t.replaceAll('{{service}}', name).replaceAll('{{snake}}', name.replace(/-/g, '_')));
  }
  writeFileSync(join(appDir, 'project.json'), `${JSON.stringify(projectJson(dir, port), null, 2)}\n`);
  writeFileSync(gatewayConfig, gateway);

  const serviceSecret = secret(32);
  const dbPassword = secret(24);
  const db = name.replace(/-/g, '_');
  let serviceEnv = readFileSync(join(appDir, '.env.example'), 'utf8');
  for (const [key, value] of [
    ['APP_NAME', dir],
    ['INTERNAL_SERVICE_SECRET', serviceSecret],
    ['DATABASE_URL', `postgres://${db}:${dbPassword}@127.0.0.1:${gatewayDbPort(root, 'pgsql')}/${db}`],
    ['KAFKA_GROUP_ID', dir],
    ['KAFKA_TOPIC_DEFAULT', `${name}.events`],
  ]) serviceEnv = setEnv(serviceEnv, key, value);
  writeFileSync(join(appDir, '.env'), serviceEnv);
  wireGatewayEnv(root, { env, port, serviceSecret, dbPassword, dir });
  const example = join(root, 'apps', 'api', '.env.example');
  if (existsSync(example) && !readFileSync(example, 'utf8').includes(`GATEWAY_${env}_ENABLED`)) {
    editFile(example, (t) => `${t.trimEnd()}\n\nGATEWAY_${env}_ENABLED=false\n${env}_SERVICE_URL=http://127.0.0.1:${port}\n${env}_SERVICE_SECRET=\n`);
  }

  const compose = join(root, 'docker-compose.yml');
  if (existsSync(compose)) {
    const marker = '  # @nestlaravel:services';
    editFile(compose, (t) =>
      t.includes(`  ${dir}:`)
        ? t
        : t
            .replace(marker, () => `${composeBlock({ name, dir, env })}${marker}`)
            .replace('      # @nestlaravel:gateway-env', () => `      ${env}_SERVICE_URL: http://${dir}:80\n      ${env}_SERVICE_SECRET: \${${env}_SERVICE_SECRET:?Set ${env}_SERVICE_SECRET in .env}\n      GATEWAY_${env}_ENABLED: "true"\n      # @nestlaravel:gateway-env`),
    );
  }
  const docker = join(root, 'infrastructure', 'docker');
  ensureDir(docker);
  writeIfAbsent(join(docker, 'go-service.Dockerfile'), readFileSync(join(templatesDir(), 'addons', 'docker', 'go-service.Dockerfile'), 'utf8'));
  writePostgresInit(root, name);

  // CI runs every "test" target, so it needs Go as well as PHP.
  const ci = join(root, '.github', 'workflows', 'ci.yml');
  if (existsSync(ci) && !readFileSync(ci, 'utf8').includes('actions/setup-go')) {
    editFile(ci, (t) => t.replace(/^( *)- run: npm ci/m, (line, indent) => `${indent}- uses: actions/setup-go@v5\n${indent}  with: { go-version: '1.27', cache: false }\n${line}`));
  }

  writeManifest(root, { ...manifest, goServices: [...new Set([...(manifest.goServices ?? []), name])].sort() });
  await ensureGoDatabases(root);

  if (!flags['skip-install']) {
    log.step('Downloading Go modules');
    await run('go', ['mod', 'download'], { cwd: appDir });
  }

  log.ok(`Go service ${c.bold(dir)} created (port ${port}, gateway route /api/v1/${name})`);
  log.info(c.dim(`  apps/${dir}/README.md explains the layout and the event rules.`));
  log.cmd('npx nestlaravel dev');
}
