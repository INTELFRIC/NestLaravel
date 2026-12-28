import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { composeFile, languageOf, newKeyPair, withDependencies, writeEnvFiles } from '../src/generators/platform.js';
import { getEnv } from '../src/secrets.js';

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

test('dependencies come first and unknown names are refused', () => {
  assert.deepEqual(withDependencies(['notifications', 'media']), ['auth', 'media', 'notifications']);
  assert.throws(() => withDependencies(['billing']), /Unknown service/);
});

test('the key pair is usable and base64 encoded', () => {
  const pair = newKeyPair();
  createPrivateKey(Buffer.from(pair.private, 'base64').toString());
  createPublicKey(Buffer.from(pair.public, 'base64').toString());
});

test('env files share one public key, keep the private key in auth, and survive a second run', () => {
  const root = mkdtempSync(join(tmpdir(), 'nl-platform-'));
  dirs.push(root);
  writeFileSync(join(root, 'nestlaravel.json'), '{"name":"shop"}');
  for (const name of ['auth', 'media']) {
    mkdirSync(join(root, 'apps', `${name}-service`), { recursive: true });
    writeFileSync(join(root, 'apps', `${name}-service`, '.env.example'), 'APP_KEY=\nAUTH_PUBLIC_KEY=\nSERVICE_API_KEY=\n');
  }
  const services = [{ name: 'auth', port: 8101 }, { name: 'media', port: 8102 }];
  const snapshot = () => ['auth', 'media'].map((n) => readFileSync(join(root, 'apps', `${n}-service`, '.env'), 'utf8'));

  writeEnvFiles(root, services);
  const [auth, media] = snapshot();
  assert.equal(getEnv(auth, 'AUTH_PUBLIC_KEY'), getEnv(media, 'AUTH_PUBLIC_KEY'));
  assert.ok(getEnv(auth, 'AUTH_PRIVATE_KEY'));
  assert.equal(getEnv(media, 'AUTH_PRIVATE_KEY'), undefined);
  assert.equal(getEnv(media, 'SERVICE_API_KEY').length, 64);
  assert.match(readFileSync(join(root, '.env'), 'utf8'), /^MEDIA_DB_PASSWORD=[0-9a-f]{48}$/m);

  writeEnvFiles(root, services);
  assert.deepEqual(snapshot(), [auth, media]);
});

test('compose: own database per service, a worker for notifications only', () => {
  const file = composeFile([{ name: 'auth', port: 8101 }, { name: 'notifications', port: 8103 }]);
  assert.match(file, /^ {2}auth-db:$/m);
  assert.match(file, /^ {2}notifications-worker:$/m);
  assert.doesNotMatch(file, /media/);
});

test('Rust and Go services build their own images on the shared network', () => {
  const services = [{ name: 'auth', port: 8101 }, { name: 'media', port: 8102 }, { name: 'notifications', port: 8103 }];
  for (const language of ['rust', 'go']) {
    const file = composeFile(services, language);
    assert.match(file, new RegExp(`platform-${language}\\.Dockerfile`));
    assert.doesNotMatch(file, /queue:work/);
    assert.match(file, /^networks:\n {2}default:\n {4}name: \$\{COMPOSE_PROJECT_NAME:-nestlaravel\}-platform$/m);
  }
});

test('the language of an installed service is read from its files', () => {
  const root = mkdtempSync(join(tmpdir(), 'nl-language-'));
  dirs.push(root);
  assert.equal(languageOf(root), 'rust');
  writeFileSync(join(root, 'go.mod'), '');
  assert.equal(languageOf(root), 'go');
  writeFileSync(join(root, 'composer.json'), '{}');
  assert.equal(languageOf(root), 'php');
});
