import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The sources themselves, so that the test runs without built templates (as in CI).
const screens = fileURLToPath(new URL('../addons/portal-auth', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

test('--auth writes the screens, the service URLs and the portal settings', async () => {
  const { writeAuthApp } = await import('../src/generators/portal-auth.js');
  const root = mkdtempSync(join(tmpdir(), 'nl-portal-'));
  dirs.push(root);
  writeFileSync(join(root, 'nestlaravel.json'), JSON.stringify({ name: 'shop', platform: [{ name: 'media', port: 9002 }] }));
  writeFileSync(join(root, '.env'), 'AUTH_PORT=18101\n');
  const dir = join(root, 'apps', 'admin-portal');
  mkdirSync(dir, { recursive: true });
  writeAuthApp(root, dir, { 'package.json': '{}', 'src/app/page.tsx': 'starter', 'src/lib/api.ts': 'starter' }, { title: 'Admin "Portal"', role: 'admin', registration: false }, screens);

  for (const page of ['(auth)/login', '(auth)/register', '(auth)/forgot-password', '(auth)/reset-password', '(auth)/verify-email', '(app)', '(app)/media', '(app)/notifications', '(app)/settings/two-factor']) {
    assert.ok(existsSync(join(dir, 'src', 'app', page, 'page.tsx')), page);
  }
  // Two pages for "/" would break the build.
  assert.ok(!existsSync(join(dir, 'src', 'app', 'page.tsx')));
  assert.ok(!existsSync(join(dir, 'src', 'lib', 'api.ts')));
  assert.match(readFileSync(join(dir, 'src', 'portal.ts'), 'utf8'), /name: "Admin \\"Portal\\"",[\s\S]*role: "admin",[\s\S]*registration: false,/);
  assert.match(readFileSync(join(dir, '.env.local'), 'utf8'), /NEXT_PUBLIC_MEDIA_URL=http:\/\/localhost:9002\/api/);
  assert.match(readFileSync(join(dir, '.env.local'), 'utf8'), /NEXT_PUBLIC_AUTH_URL=http:\/\/localhost:18101\/api/);
});
