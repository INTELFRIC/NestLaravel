import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backendOf, isNative } from '../backends.js';
import { run } from '../exec.js';
import { copyTree, editFile, ensureDir, templatesDir, writeIfAbsent } from '../fsx.js';
import { appKey, getEnv, secret, setEnv } from '../secrets.js';
import { c, CliError, log } from '../ui.js';
import { readManifest, toEnvName, writeManifest } from '../workspace.js';

/**
 * `nestlaravel add auth|media|notifications`
 *
 * Ready-made services that work with every backend: they are copied into apps/<name>-service (yours to change),
 * run in Docker (docker-compose.services.yml), and are called over HTTP. apps/api gets a small client.
 */
export const PLATFORM = {
  auth: { port: 8101, needs: [] },
  media: { port: 8102, needs: ['auth'] },
  notifications: { port: 8103, needs: ['auth'] },
};
export const COMPOSE_FILE = 'docker-compose.services.yml';
/** Present in every platform service; other commands use it to tell them from generated microservices. */
export const MARKER = '.platform-service';

/** Requested services plus what they depend on, auth first. */
export function withDependencies(names) {
  const unknown = names.filter((n) => !Object.hasOwn(PLATFORM, n));
  if (unknown.length) throw new CliError(`Unknown service "${unknown[0]}". Available: ${Object.keys(PLATFORM).join(', ')}`);
  const wanted = new Set(names.flatMap((n) => [...PLATFORM[n].needs, n]));
  return Object.keys(PLATFORM).filter((n) => wanted.has(n));
}

export function newKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { private: Buffer.from(privateKey).toString('base64'), public: Buffer.from(publicKey).toString('base64') };
}

const appDir = (root, name) => join(root, 'apps', `${name}-service`);
const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');

export function composeFile(services) {
  const blocks = services.map(({ name, port }) => {
    const env = toEnvName(name);
    const volume = name === 'media' ? '\n    volumes:\n      - media_files:/var/www/html/storage/app' : '';
    const web = `  ${name}:
    <<: &${name}
      image: \${COMPOSE_PROJECT_NAME:-nestlaravel}/${name}-service:\${IMAGE_TAG:-dev}
      build:
        context: .
        dockerfile: infrastructure/docker/service.Dockerfile
        args:
          APP_DIR: apps/${name}-service
      env_file:
        - path: ./apps/${name}-service/.env
      restart: unless-stopped
      stop_grace_period: 40s
    environment: &${name}-env
      APP_URL: \${${env}_PUBLIC_URL:-http://localhost:\${${env}_PORT:-${port}}}
      DB_CONNECTION: pgsql
      DB_HOST: ${name}-db
      DB_PORT: 5432
      DB_DATABASE: ${name}
      DB_USERNAME: ${name}
      DB_PASSWORD: \${${env}_DB_PASSWORD:?Set ${env}_DB_PASSWORD in .env}
      RUN_MIGRATIONS: "1"
    ports:
      - "127.0.0.1:\${${env}_PORT:-${port}}:80"${volume}
    depends_on:
      ${name}-db:
        condition: service_healthy

  ${name}-db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: ${name}
      POSTGRES_USER: ${name}
      POSTGRES_PASSWORD: \${${env}_DB_PASSWORD:?Set ${env}_DB_PASSWORD in .env}
    volumes:
      - ${name}_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${name} -d ${name}"]
      interval: 5s
      timeout: 5s
      retries: 20
`;
    if (name !== 'notifications') return web;
    return `${web}
  notifications-worker:
    <<: *notifications
    command: ["php", "artisan", "queue:work", "--sleep=1", "--tries=3", "--max-time=3600"]
    environment:
      <<: *notifications-env
      RUN_MIGRATIONS: "0"
    healthcheck:
      disable: true
    depends_on:
      notifications:
        condition: service_healthy
`;
  });
  const volumes = services.flatMap(({ name }) => [`  ${name}_data:`, ...(name === 'media' ? ['  media_files:'] : [])]);

  return `# Platform services, written by "nestlaravel add". Put your own services in another Compose file.
#
#   docker compose -f ${COMPOSE_FILE} up -d --build      ("nestlaravel dev" does this for you)
name: \${COMPOSE_PROJECT_NAME:-nestlaravel}-services

services:
${blocks.join('\n')}
  # Catches every outgoing mail in development: http://localhost:8125
  services-mailpit:
    image: axllent/mailpit:v1.21
    restart: unless-stopped
    ports:
      - "127.0.0.1:\${SERVICES_MAIL_UI_PORT:-8125}:8025"

volumes:
${volumes.join('\n')}
`;
}

/** Create the missing secrets and .env files. Safe to run again, e.g. after cloning the repository. */
export function writeEnvFiles(root, services) {
  const rootEnvPath = join(root, '.env');
  let rootEnv = read(rootEnvPath);
  const authEnvPath = join(appDir(root, 'auth'), '.env');
  const existing = read(authEnvPath);
  const keys =
    getEnv(existing, 'AUTH_PRIVATE_KEY') && getEnv(existing, 'AUTH_PUBLIC_KEY')
      ? { private: getEnv(existing, 'AUTH_PRIVATE_KEY'), public: getEnv(existing, 'AUTH_PUBLIC_KEY') }
      : newKeyPair();

  for (const { name, port } of services) {
    const dir = appDir(root, name);
    const file = join(dir, '.env');
    let env = read(file) || read(join(dir, '.env.example'));
    if (!getEnv(env, 'APP_KEY')) env = setEnv(env, 'APP_KEY', appKey());
    if (!read(file)) env = setEnv(setEnv(env, 'APP_NAME', `${readManifest(root).name}-${name}`), 'APP_URL', `http://localhost:${port}`);
    env = setEnv(env, 'AUTH_PUBLIC_KEY', keys.public);
    if (name === 'auth') env = setEnv(env, 'AUTH_PRIVATE_KEY', keys.private);
    else if (!getEnv(env, 'SERVICE_API_KEY')) env = setEnv(env, 'SERVICE_API_KEY', secret(32));
    writeFileSync(file, env);

    const password = `${toEnvName(name)}_DB_PASSWORD`;
    if (!getEnv(rootEnv, password)) rootEnv = setEnv(rootEnv, password, secret(24));
  }
  writeFileSync(rootEnvPath, rootEnv);
}

/** Tell apps/api where the services are and copy the client for its language. */
function wireBackend(root, services) {
  const backend = backendOf(root);
  const api = join(root, 'apps', 'api');
  const clients = join(templatesDir(), 'addons', 'clients', backend);

  for (const file of ['.env', '.env.example']) {
    const path = join(api, file);
    if (!existsSync(path)) continue;
    let env = read(path);
    for (const { name, port } of services) {
      const key = `PLATFORM_${toEnvName(name)}`;
      env = setEnv(env, `${key}_URL`, `http://127.0.0.1:${port}`);
      if (name !== 'auth') {
        const value = file === '.env' ? getEnv(read(join(appDir(root, name), '.env')), 'SERVICE_API_KEY') : '';
        env = setEnv(env, `${key}_KEY`, value ?? '');
      }
    }
    writeFileSync(path, env);
  }

  const put = (from, to) => {
    ensureDir(join(to, '..'));
    writeIfAbsent(to, read(join(clients, from)));
  };
  if (backend === 'go') put('platform.go', join(api, 'platform', 'platform.go'));
  else if (backend === 'rust') {
    put('platform.rs', join(api, 'src', 'platform.rs'));
    const lib = join(api, 'src', 'lib.rs');
    if (existsSync(lib) && !/^pub mod platform;/m.test(read(lib))) editFile(lib, (t) => `${t.trimEnd()}\npub mod platform;\n`);
  } else {
    put('Platform.php', join(api, 'app', 'Infrastructure', 'Platform', 'Platform.php'));
    put('platform_services.php', join(api, 'config', 'platform_services.php'));
  }
}

function copyService(root, name) {
  const source = join(templatesDir(), 'addons');
  const dir = appDir(root, name);
  copyTree(join(source, 'base'), dir);
  copyTree(join(source, name), dir, { overwrite: true });
  const example = `${read(join(dir, '.env.example')).trimEnd()}\n${read(join(dir, 'env.extra'))}`;
  writeFileSync(join(dir, '.env.example'), example);
  writeFileSync(join(dir, MARKER), `${name}\n`);
}

export async function addPlatformServices(root, names, flags = {}) {
  const manifest = readManifest(root);
  const native = isNative(backendOf(root));
  const installed = manifest.platform ?? [];
  const added = [];

  const wanted = withDependencies(names);
  // Check everything before writing anything.
  for (const name of wanted) {
    if (existsSync(appDir(root, name)) && !existsSync(join(appDir(root, name), MARKER))) {
      throw new CliError(`apps/${name}-service already exists and is not the NestLaravel ${name} service. Rename it first.`);
    }
  }

  for (const name of wanted) {
    if (existsSync(appDir(root, name))) continue;
    log.step(`Adding apps/${name}-service`);
    copyService(root, name);
    if (!native) {
      // PHP workspaces run the service's tests with everything else.
      const project = {
        name: `${name}-service`,
        $schema: '../../node_modules/nx/schemas/project-schema.json',
        projectType: 'application',
        tags: ['type:platform-service'],
        targets: { test: { executor: 'nx:run-commands', options: { command: 'php artisan test', cwd: `apps/${name}-service` } } },
      };
      writeFileSync(join(appDir(root, name), 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
    }
    added.push(name);
  }

  const services = Object.keys(PLATFORM)
    .filter((n) => wanted.includes(n) || installed.some((s) => s.name === n))
    .filter((n) => existsSync(appDir(root, n)))
    .map((n) => installed.find((s) => s.name === n) ?? { name: n, port: PLATFORM[n].port });

  const docker = join(root, 'infrastructure', 'docker');
  ensureDir(join(docker, 'services'));
  const workspaceDocker = join(templatesDir(), 'workspace', 'infrastructure', 'docker');
  for (const file of ['nginx.conf', 'supervisord.conf', 'php.ini', 'entrypoint.sh']) {
    writeIfAbsent(join(docker, 'services', file), read(join(workspaceDocker, file)));
  }
  writeIfAbsent(join(docker, 'service.Dockerfile'), read(join(templatesDir(), 'addons', 'docker', 'service.Dockerfile')));
  writeFileSync(join(root, COMPOSE_FILE), composeFile(services));
  const ignore = join(root, '.dockerignore');
  if (!/^\*\*\/vendor$/m.test(read(ignore))) writeFileSync(ignore, `${read(ignore).trimEnd()}\n**/vendor\n`);

  writeEnvFiles(root, services);
  wireBackend(root, services);
  writeManifest(root, { ...manifest, platform: services });

  if (!native && !flags['skip-install']) {
    for (const name of added) {
      log.step(`Installing PHP dependencies for ${name}-service`);
      await run('composer', ['install', '--no-interaction', '--prefer-dist', '--no-progress'], { cwd: appDir(root, name) });
    }
  }

  log.ok(added.length ? `Added: ${added.join(', ')}` : 'Already installed; missing secrets and files were restored.');
  for (const { name, port } of services) log.info(`  ${name.padEnd(14)} http://localhost:${port}/api   ${c.dim(`apps/${name}-service/README.md`)}`);
  log.info(c.dim(`  Client for your backend: apps/api/${{ go: 'platform/', rust: 'src/platform.rs', php: 'app/Infrastructure/Platform/' }[backendOf(root)]}`));
  log.info(`Start them (needs Docker): ${c.bold('npx nestlaravel dev')}`);
}
