import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { backendOf, requirePhp } from '../src/backends.js';
import { parseBackend } from '../src/commands/create.js';
import { appEnv, composeFile, infraCompose, projectJson } from '../src/commands/create-native.js';
import { gatewayDbConfig } from '../src/commands/tasks.js';
import { nativeNodeOk } from '../src/doctor.js';

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function workspace(manifest, env = '') {
  const root = mkdtempSync(join(tmpdir(), 'nl-backend-'));
  dirs.push(root);
  writeFileSync(join(root, 'nestlaravel.json'), JSON.stringify(manifest));
  mkdirSync(join(root, 'apps', 'api'), { recursive: true });
  writeFileSync(join(root, 'apps', 'api', '.env'), env);
  return root;
}

test('backend choice: names, prompt numbers, default and rejection', () => {
  assert.equal(parseBackend(''), 'php');
  assert.equal(parseBackend('2'), 'rust');
  assert.equal(parseBackend('Go'), 'go');
  assert.throws(() => parseBackend('java'), /--backend must be one of/);
});

test('old workspaces are PHP; PHP-only features are refused elsewhere', () => {
  assert.equal(backendOf(workspace({ name: 'old' })), 'php');
  requirePhp(workspace({ backend: 'php' }), 'add tenancy');
  assert.throws(() => requirePhp(workspace({ backend: 'go' }), 'add tenancy'), /needs the PHP backend/);
});

test('app env and the dev database probe agree', () => {
  const secrets = { db: 'pgsql', dbPort: 5433, dbPassword: 'abc', redisPassword: 'def' };
  const env = appEnv('rust', 'DB_CONNECTION=postgres\nDATABASE_URL=x\n', secrets);
  assert.match(env, /^DATABASE_URL=postgres:\/\/app:abc@127\.0\.0\.1:5433\/app$/m);
  assert.match(env, /^REDIS_URL=redis:\/\/:def@127\.0\.0\.1:6379$/m);
  const db = gatewayDbConfig(workspace({ backend: 'rust' }, env));
  assert.deepEqual([db.driver, db.port, db.username, db.password], ['pgsql', 5433, 'app', 'abc']);
  const sqlite = gatewayDbConfig(workspace({ backend: 'go' }, 'DATABASE_URL=sqlite:storage/database.sqlite\n'));
  assert.equal(sqlite.driver, 'sqlite');
  assert.match(sqlite.sqliteFile, /apps.api.storage.database\.sqlite$/);
});

test('infrastructure has no Kafka, and Postgres only when it is the database', () => {
  const php = readFileSync(fileURLToPath(new URL('../../../docker-compose.infra.yml', import.meta.url)), 'utf8');
  const pg = infraCompose(php, 'pgsql');
  assert.doesNotMatch(pg, /kafka/i);
  assert.match(pg, /^  postgres:$/m);
  assert.match(pg, /^  redis:$/m);
  assert.match(pg, /^  mailpit:$/m);
  assert.doesNotMatch(infraCompose(php, 'sqlite'), /postgres/i);
});

test('generated compose and Nx targets follow the backend', () => {
  assert.match(composeFile('rust', 'pgsql'), /DATABASE_URL: postgres:\/\/\$\{POSTGRES_USER:-app\}:\$\{POSTGRES_PASSWORD:\?/);
  assert.match(composeFile('go', 'sqlite'), /app_storage:\/srv\/app\/storage/);
  assert.equal(projectJson('rust').targets.test.options.command, 'cargo test');
  assert.equal(projectJson('go').targets.migrate.options.command, 'go run . migrate');
});

test('Node versions accepted by the Rust/Go starters', () => {
  assert.equal(nativeNodeOk('20.19.0'), false);
  assert.equal(nativeNodeOk('22.17.0'), false);
  assert.equal(nativeNodeOk('24.17.0'), true);
  assert.equal(nativeNodeOk('26.0.0'), true);
});
