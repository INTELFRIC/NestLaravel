import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { composeBlock, projectJson, registerInGateway } from '../src/generators/go-service.js';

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
  assert.match(projectJson('stock-service', 8004).targets.serve.options.command, /--port=8004/);
  const block = composeBlock({ name: 'stock', dir: 'stock-service', env: 'STOCK' });
  for (const name of ['stock-service', 'stock-service-outbox', 'stock-service-consumer']) assert.ok(block.includes(`  ${name}:\n`));
  assert.doesNotMatch(block, /^\s+ports:/m);
});
