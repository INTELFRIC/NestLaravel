import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addKafka, addToCompose, composeBlock, nativeDbPort, projectJson, registerInGateway } from '../src/generators/native-service.js';
import { composeFile, infraCompose } from '../src/commands/create-native.js';

const gateway = readFileSync(fileURLToPath(new URL('../../../apps/api/config/gateway.php', import.meta.url)), 'utf8');

test('a Go service is added to the real gateway config once, with either line ending', () => {
  const service = { name: 'stock', env: 'STOCK', port: 8004 };
  for (const text of [gateway.replace(/\r\n/g, '\n'), gateway.replace(/\r?\n/g, '\r\n')]) {
    const out = registerInGateway(text, service);
    assert.match(out, /'stock' => \[[\s\S]*STOCK_SERVICE_SECRET[\s\S]*'default_timeout'/);
    assert.equal(registerInGateway(out, service), out);
  }
  assert.throws(() => registerInGateway('<?php return [];', service), /by hand/);
});

test('Go service wiring: own port, never published, web + outbox + consumer', () => {
  assert.match(projectJson('go', 'stock-service', 8004).targets.serve.options.command, /--port=8004/);
  assert.equal(projectJson('rust', 'stock-service', 8004).targets.test.options.command, 'cargo test');
  const block = composeBlock('go', { name: 'stock', dir: 'stock-service', env: 'STOCK' });
  for (const name of ['stock-service', 'stock-service-outbox', 'stock-service-consumer']) assert.ok(block.includes(`  ${name}:\n`));
  assert.doesNotMatch(block, /^\s+ports:/m);
});

const phpInfra = readFileSync(fileURLToPath(new URL('../../../docker-compose.infra.yml', import.meta.url)), 'utf8');

test('Rust and Go workspaces gain services, gateway settings and Kafka, also without markers', () => {
  const current = composeFile('rust', 'pgsql');
  const old = current.replace(/^.*@nestlaravel.*\n/gm, '').replace(/^$/, '');
  for (const compose of [current, old]) {
    const service = { name: 'stock', dir: 'stock-service', env: 'STOCK', native: true };
    const out = addToCompose(compose, 'rust', service);
    assert.match(out, /^ {6}GATEWAY_STOCK_ENABLED: "true"$/m);
    assert.match(out, /PLATFORM_AUTH_URL: http:\/\/auth:80/);
    assert.match(out, /^ {4}networks: \[internal, platform\]$/m);
    assert.match(out, /^networks:\n {2}platform:\n {4}external: true$/m);
    assert.match(out, /^ {2}stock-service-consumer:$/m);
    assert.equal(addToCompose(out, 'rust', service), out);
    const two = addToCompose(out, 'rust', { ...service, name: 'bill', dir: 'bill-service', env: 'BILL' });
    assert.equal(two.match(/PLATFORM_AUTH_URL/g).length, 1);
  }
  const infra = addKafka(infraCompose(phpInfra, 'pgsql'), phpInfra);
  assert.match(infra, /^ {2}kafka:$/m);
  assert.match(infra, /^ {2}kafka_data:$/m);
  assert.equal(addKafka(infra, phpInfra), infra);
});

test('a Rust or Go service uses the Postgres port of the app', () => {
  const root = mkdtempSync(join(tmpdir(), 'nl-dbport-'));
  mkdirSync(join(root, 'apps', 'api'), { recursive: true });
  assert.equal(nativeDbPort(root), '5432');
  writeFileSync(join(root, 'apps', 'api', '.env'), 'DATABASE_URL=postgres://app:abc@127.0.0.1:15432/app\n');
  assert.equal(nativeDbPort(root), '15432');
  rmSync(root, { recursive: true, force: true });
});
