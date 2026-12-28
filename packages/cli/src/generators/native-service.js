import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from '../doctor.js';
import { capture, run } from '../exec.js';
import { copyTree, editFile, ensureDir, listFiles, templatesDir, writeIfAbsent } from '../fsx.js';
import { getEnv, secret, setEnv } from '../secrets.js';
import { c, CliError, log } from '../ui.js';
import { RUNTIME } from '../versions.js';
import { readManifest, toEnvName, validateName, writeManifest } from '../workspace.js';
import { addPlatformServices } from './platform.js';
import { gatewayDbPort, wireGatewayEnv, writePostgresInit } from './service.js';

/**
 * `nestlaravel generate service <name>` in a Rust or Go language: a microservice behind the gateway.
 * In a Rust or Go workspace the gateway is apps/api itself; in a PHP workspace (--lang go) it is the PHP proxy.
 */

const LANGUAGES = {
  go: {
    label: 'Go',
    manifest: 'goServices',
    template: 'go-service',
    dockerfile: 'go-service.Dockerfile',
    rename: /\.(go|md)$/,
    command: '/app/service',
    tasks: (port) => ({
      serve: `go run . serve --port=${port}`,
      outbox: 'go run . outbox',
      consume: 'go run . consume',
      test: 'go test ./...',
      lint: 'go vet ./...',
      migrate: 'go run . migrate',
    }),
    ci: ['actions/setup-go', "- uses: actions/setup-go@v5\n  with: { go-version: '1.27', cache: false }"],
  },
  rust: {
    label: 'Rust',
    manifest: 'rustServices',
    template: 'rust-service',
    dockerfile: 'rust-service.Dockerfile',
    rename: /\.(rs|md)$/,
    command: '/app/service',
    tasks: (port) => ({
      serve: `cargo run -- serve --port=${port}`,
      // Kafka support compiles librdkafka: Linux and macOS.
      outbox: 'cargo run --features kafka -- outbox',
      consume: 'cargo run --features kafka -- consume',
      test: 'cargo test',
      lint: 'cargo clippy --all-targets -- -D warnings',
      migrate: 'cargo run -- migrate',
    }),
    ci: ['dtolnay/rust-toolchain', '- uses: dtolnay/rust-toolchain@stable\n  with: { components: clippy }'],
  },
};

const template = (...path) => readFileSync(join(templatesDir(), ...path), 'utf8');

/** The port in apps/api's DATABASE_URL: Rust and Go apps have no DB_PORT. */
export function nativeDbPort(root) {
  const file = join(root, 'apps', 'api', '.env');
  const url = existsSync(file) ? getEnv(readFileSync(file, 'utf8'), 'DATABASE_URL') : '';
  return url?.match(/^postgres(?:ql)?:\/\/[^/]*:(\d+)\//)?.[1] ?? '5432';
}

/** Next free port after every "--port=N" already used by an app. */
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

export function projectJson(language, dir, port) {
  const target = (command, cwd = `apps/${dir}`) => ({ executor: 'nx:run-commands', options: { command, cwd } });
  const targets = Object.fromEntries(Object.entries(LANGUAGES[language].tasks(port)).map(([name, command]) => [name, target(command)]));
  targets.test.cache = false;
  return {
    name: dir,
    $schema: '../../node_modules/nx/schemas/project-schema.json',
    projectType: 'application',
    tags: ['type:microservice', `stack:${language}-service`],
    targets: { ...targets, build: { ...target(`docker compose build ${dir}`, '.'), cache: false } },
  };
}

export function composeBlock(language, { name, dir, env }) {
  const { dockerfile, command } = LANGUAGES[language];
  const db = name.replace(/-/g, '_');
  const service = (suffix, run, extra = '', needs = '') => `  ${dir}${suffix}:
    image: \${REGISTRY:-nestlaravel}/${dir}:\${IMAGE_TAG:-dev}
    build:
      context: .
      dockerfile: infrastructure/docker/${dockerfile}
      args:
        APP_DIR: apps/${dir}
    command: ${run}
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
${needs}${extra}`;
  // The web container applies the migrations, so the others start after it.
  const afterWeb = `      ${dir}:\n        condition: service_healthy\n`;
  const web = service(
    '',
    `["sh", "-c", "${command} migrate && exec ${command} serve --host=0.0.0.0 --port=80"]`,
    `    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1/up"]
      interval: 10s
      retries: 12
    # INTERNAL: intentionally no "ports:" — only the gateway may reach this service.
`,
  );
  return `${web}
${service('-outbox', `["${command}", "outbox"]`, '', afterWeb)}
${service('-consumer', `["${command}", "consume"]`, '', afterWeb)}
`;
}

/** Add the service containers to docker-compose.yml and point the gateway container at them. */
export function addToCompose(compose, language, { name, dir, env, native }) {
  if (compose.includes(`  ${dir}:\n`)) return compose;
  const block = composeBlock(language, { name, dir, env });
  const settings = [
    `${env}_SERVICE_URL: http://${dir}:80`,
    `${env}_SERVICE_SECRET: \${${env}_SERVICE_SECRET:?Set ${env}_SERVICE_SECRET in .env}`,
    `GATEWAY_${env}_ENABLED: "true"`,
  ];
  let out = compose.replace(/\r\n/g, '\n');
  if (native) {
    // Rust and Go workspaces created before microservices existed have no markers yet.
    if (!out.includes('# @nestlaravel:gateway-env')) {
      out = out.replace(/^( +)REDIS_URL: .*$/m, (line, indent) => `${line}\n${indent}# @nestlaravel:gateway-env`);
    }
    // The gateway signs users in through the auth service, on the platform services' own network.
    if (!out.includes('PLATFORM_AUTH_URL')) {
      settings.unshift('PLATFORM_AUTH_URL: http://auth:80', 'PLATFORM_MEDIA_URL: http://media:80', 'PLATFORM_NOTIFICATIONS_URL: http://notifications:80');
      out = out.replace(/^  app:\n    <<: \*app\n(?:    extra_hosts: .*\n)?/m, '  app:\n    <<: *app\n    networks: [internal, platform]\n');
      const network = '  platform:\n    external: true\n    name: ${COMPOSE_PROJECT_NAME:-nestlaravel}-platform\n';
      out = /^networks:\n/m.test(out) ? out.replace(/^networks:\n/m, (head) => `${head}${network}`) : out.replace(/^services:\n/m, (head) => `networks:\n${network}\n${head}`);
    }
  }
  if (!out.includes('# @nestlaravel:services')) out = `${out.trimEnd()}\n\n  # @nestlaravel:services\n`;
  if (!out.includes('# @nestlaravel:gateway-env')) throw new CliError('docker-compose.yml has no gateway environment to extend; add the service settings by hand.');
  return out
    .replace('  # @nestlaravel:services', () => `${block}  # @nestlaravel:services`)
    .replace(/^( +)# @nestlaravel:gateway-env.*$/m, (marker, indent) => `${settings.map((s) => `${indent}${s}`).join('\n')}\n${marker}`);
}

/** Rust and Go workspaces have no Kafka until a microservice needs it. */
export function addKafka(infra, phpInfra) {
  if (/^  kafka:$/m.test(infra)) return infra;
  const block = phpInfra.replace(/\r\n/g, '\n').match(/^  kafka:\n(?:(?:    .*)?\n)+/m)?.[0];
  if (!block) throw new CliError('The Kafka service definition is missing from the templates.');
  let out = infra.replace(/\r\n/g, '\n').replace(/^services:\n/m, (head) => `${head}${block}`);
  out = /^volumes:\n/m.test(out) ? out.replace(/^volumes:\n/m, (head) => `${head}  kafka_data:\n`) : `${out.trimEnd()}\n\nvolumes:\n  kafka_data:\n`;
  return out;
}

/**
 * Postgres runs its init scripts only when the volume is first created, so a service added later needs its role
 * and database created here. Idempotent; does nothing when the project's Postgres container is not running.
 */
export async function ensureServiceDatabases(root) {
  const manifest = readManifest(root);
  const services = [...(manifest.goServices ?? []), ...(manifest.rustServices ?? [])];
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

/** Mount the gateway into a Rust or Go apps/api. Safe to run again. */
export async function wireNativeGateway(root, language) {
  const api = join(root, 'apps', 'api');
  const source = (file) => template('addons', 'gateway', language, file);
  if (language === 'go') {
    const routes = join(api, 'routes', 'api.go');
    const text = existsSync(routes) ? readFileSync(routes, 'utf8') : '';
    const signature = /func API\((\w+) \*routing\.Router[^)]*\) \{\r?\n/;
    if (!signature.test(text)) throw new CliError('apps/api/routes/api.go has no "func API(route *routing.Router, …)" to add the gateway to.');
    ensureDir(join(api, 'gateway'));
    writeIfAbsent(join(api, 'gateway', 'gateway.go'), source('gateway.go'));
    if (text.includes('gateway.Handler()')) return;
    editFile(routes, (t) =>
      t
        .replace(/^import \(\r?\n/m, (head) => `${head}\t"app/gateway"\n`)
        .replace(signature, (head, router) => `${head}\t${router}.Handle("/v1/{service}", gateway.Handler())\n\t${router}.Handle("/v1/{service}/{path...}", gateway.Handler())\n`),
    );
    await run('gofmt', ['-w', 'routes/api.go'], { cwd: api, allowFailure: true });
    return;
  }
  const lib = join(api, 'src', 'lib.rs');
  const routes = join(api, 'src', 'routes', 'api.rs');
  const signature = /pub fn routes\((\w+): &mut Router\) \{\r?\n/;
  if (!existsSync(lib) || !existsSync(routes) || !signature.test(readFileSync(routes, 'utf8'))) {
    throw new CliError('apps/api/src/routes/api.rs has no "pub fn routes(route: &mut Router)" to add the gateway to.');
  }
  writeIfAbsent(join(api, 'src', 'gateway.rs'), source('gateway.rs'));
  if (!/^pub mod gateway;/m.test(readFileSync(lib, 'utf8'))) editFile(lib, (t) => `${t.trimEnd()}\npub mod gateway;\n`);
  if (!readFileSync(routes, 'utf8').includes('crate::gateway::routes')) {
    editFile(routes, (t) => t.replace(signature, (head, router) => `${head}    crate::gateway::routes(${router});\n`));
  }
  // What gateway.rs uses beyond the starter's own dependencies.
  const cargo = join(api, 'Cargo.toml');
  const needed = {
    axum: 'axum = "0.8"',
    hex: 'hex = "0.4"',
    hmac: 'hmac = "0.12"',
    http: 'http = "1"',
    reqwest: 'reqwest = { version = "0.12", default-features = false, features = ["rustls-tls"] }',
    sha2: 'sha2 = "0.10"',
    uuid: 'uuid = { version = "1", features = ["v4"] }',
  };
  editFile(cargo, (t) => {
    const missing = Object.entries(needed).filter(([name]) => !new RegExp(`^${name}\\s*=`, 'm').test(t)).map(([, line]) => line);
    return missing.length ? t.replace(/^\[dependencies\]\r?\n/m, (head) => `${head}${missing.join('\n')}\n`) : t;
  });
}

export async function generateNativeService(root, rawName, flags, language) {
  const spec = LANGUAGES[language];
  const name = validateName(rawName, { kind: 'service name' });
  const dir = `${name}-service`;
  const appDir = join(root, 'apps', dir);
  const env = toEnvName(name);
  let manifest = readManifest(root);
  const backend = manifest.backend ?? 'php';
  const native = backend !== 'php';
  const gatewayConfig = join(root, 'apps', 'api', 'config', 'gateway.php');

  if (manifest.database !== 'pgsql') throw new CliError(`${spec.label} services need Postgres. This workspace was created with another --db.`);
  if (existsSync(appDir)) throw new CliError(`apps/${dir} already exists.`);
  if (!native && !existsSync(gatewayConfig)) throw new CliError('apps/api/config/gateway.php not found.');
  if (language === 'go') {
    const version = capture('go', ['version'])?.match(/go(\d+\.\d+(\.\d+)?)/)?.[1];
    if (!version || compareVersions(version, RUNTIME.go.min) < 0) throw new CliError(`Go ${RUNTIME.go.min}+ is required (found ${version ?? 'none'}): https://go.dev/dl`);
  } else if (!capture('cargo', ['--version'])) {
    throw new CliError('Rust is required: https://rustup.rs');
  }
  const port = flags.port ? Number(flags.port) : nextServicePort(root);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new CliError('--port must be an integer between 1024 and 65535.');
  // Computed first: if the PHP gateway file cannot be patched, nothing is written.
  const phpGateway = native ? null : registerInGateway(readFileSync(gatewayConfig, 'utf8'), { name, env, port });

  // A Rust or Go gateway signs users in with the auth service.
  if (native) {
    if (!(manifest.platform ?? []).some((s) => s.name === 'auth')) log.info('The gateway signs users in with the auth service, adding it first.');
    await addPlatformServices(root, ['auth'], flags);
    await wireNativeGateway(root, language);
    manifest = readManifest(root);
  }

  log.step(`Generating ${spec.label} service ${c.cyan(dir)}`);
  copyTree(join(templatesDir(), 'addons', spec.template), appDir);
  for (const file of listFiles(appDir).filter((f) => spec.rename.test(f))) {
    editFile(file, (t) => t.replaceAll('{{service}}', name).replaceAll('{{snake}}', name.replace(/-/g, '_')));
  }
  writeFileSync(join(appDir, 'project.json'), `${JSON.stringify(projectJson(language, dir, port), null, 2)}\n`);
  if (phpGateway) writeFileSync(gatewayConfig, phpGateway);

  const serviceSecret = secret(32);
  const dbPassword = secret(24);
  const db = name.replace(/-/g, '_');
  let serviceEnv = readFileSync(join(appDir, '.env.example'), 'utf8');
  for (const [key, value] of [
    ['APP_NAME', dir],
    ['INTERNAL_SERVICE_SECRET', serviceSecret],
    ['DATABASE_URL', `postgres://${db}:${dbPassword}@127.0.0.1:${native ? nativeDbPort(root) : gatewayDbPort(root, 'pgsql')}/${db}`],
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
  if (existsSync(compose)) editFile(compose, (t) => addToCompose(t, language, { name, dir, env, native }));
  const infra = join(root, 'docker-compose.infra.yml');
  if (native && existsSync(infra)) editFile(infra, (t) => addKafka(t, template('workspace', 'docker-compose.infra.yml')));
  const docker = join(root, 'infrastructure', 'docker');
  ensureDir(docker);
  writeIfAbsent(join(docker, spec.dockerfile), template('addons', 'docker', spec.dockerfile));
  writePostgresInit(root, name);

  // CI needs the toolchain and runs the service's tests.
  const ci = join(root, '.github', 'workflows', 'ci.yml');
  if (existsSync(ci)) {
    editFile(ci, (t) => {
      let out = t;
      const [marker, step] = spec.ci;
      if (!out.includes(marker)) out = out.replace(/^( *)- run: npm ci/m, (line, indent) => `${step.split('\n').map((l) => indent + l).join('\n')}\n${line}`);
      // The PHP workflow runs every Nx "test" target; the Rust and Go ones only test apps/api.
      if (native) out = `${out.trimEnd()}\n      - run: ${spec.tasks(port).test}\n        working-directory: apps/${dir}\n`;
      return out;
    });
  }

  writeManifest(root, { ...manifest, [spec.manifest]: [...new Set([...(manifest[spec.manifest] ?? []), name])].sort() });
  await ensureServiceDatabases(root);

  if (!flags['skip-install']) {
    log.step(`Downloading ${spec.label} dependencies`);
    await run(...(language === 'go' ? ['go', ['mod', 'download']] : ['cargo', ['fetch']]), { cwd: appDir });
    // The gateway's new imports (Go) are already in the starter's module graph; keep go.sum complete.
    if (native && language === 'go') await run('go', ['mod', 'tidy'], { cwd: join(root, 'apps', 'api') });
  }

  log.ok(`${spec.label} service ${c.bold(dir)} created (port ${port}, gateway route /api/v1/${name})`);
  if (native) log.info(c.dim('  Call it with an access token from the auth service.'));
  log.info(c.dim(`  apps/${dir}/README.md explains the layout and the event rules.`));
  log.cmd('npx nestlaravel dev');
}
