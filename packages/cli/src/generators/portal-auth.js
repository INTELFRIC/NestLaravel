import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyTree, templatesDir, writeIfAbsent } from '../fsx.js';
import { getEnv, setEnv } from '../secrets.js';
import { readManifest } from '../workspace.js';
import { addPlatformServices, PLATFORM } from './platform.js';

/**
 * `--auth`: a Next.js app with sign-in, account, media and notification screens on the platform services.
 * It talks to those services directly, so it works with a PHP, Rust or Go backend.
 */

export const AUTH_SERVICES = ['auth', 'media', 'notifications'];

/** Add the three services (if missing) and let the browser app at this port call them. */
export async function prepareServices(root, ports, flags = {}) {
  await addPlatformServices(root, AUTH_SERVICES, flags);
  const origins = ports.flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
  for (const name of AUTH_SERVICES) {
    for (const file of ['.env', '.env.example']) {
      const path = join(root, 'apps', `${name}-service`, file);
      if (!existsSync(path)) continue;
      let env = readFileSync(path, 'utf8');
      const current = (getEnv(env, 'CORS_ALLOWED_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      env = setEnv(env, 'CORS_ALLOWED_ORIGINS', [...new Set([...current, ...origins])].join(','));
      writeFileSync(path, env);
    }
  }
}

/** Email links open in one app. Keep port 3000 (the customer portal) when it exists. */
export function pointEmailLinks(root, port) {
  if (existsSync(join(root, 'apps', 'customer-portal'))) return;
  for (const file of ['.env', '.env.example']) {
    const path = join(root, 'apps', 'auth-service', file);
    if (existsSync(path)) writeFileSync(path, setEnv(readFileSync(path, 'utf8'), 'APP_FRONTEND_URL', `http://localhost:${port}`));
  }
}

function serviceUrls(root) {
  const installed = readManifest(root).platform ?? [];
  const file = join(root, '.env');
  const overrides = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return AUTH_SERVICES.map((name) => {
    // The root .env can move a service off its usual port (AUTH_PORT=…), as Compose reads it.
    const port = getEnv(overrides, `${name.toUpperCase()}_PORT`) || (installed.find((s) => s.name === name)?.port ?? PLATFORM[name].port);
    return `NEXT_PUBLIC_${name.toUpperCase()}_URL=http://localhost:${port}/api\n`;
  }).join('');
}

/** The screens, on top of a plain Next.js app's configuration files. Existing files are kept. */
export function writeAuthApp(root, dir, baseFiles, { title, role = '', registration = true }, screens = join(templatesDir(), 'addons', 'portal-auth')) {
  // The plain starter page and gateway client would clash with the screens.
  const skip = new Set(['src/lib/api.ts', 'src/app/layout.tsx', 'src/app/page.tsx', '.env.local', '.env.local.example']);
  for (const [file, content] of Object.entries(baseFiles)) {
    if (!skip.has(file)) writeIfAbsent(join(dir, file), content);
  }
  copyTree(screens, dir);
  writeIfAbsent(
    join(dir, 'src', 'portal.ts'),
    `// What differs between the portals.
export const portal = {
  name: ${JSON.stringify(title)},
  /** Only users with this role get past sign-in; '' allows everyone. Your API must check roles itself. */
  role: ${JSON.stringify(role)},
  /** Show "Create an account". The service's own switch is AUTH_REGISTRATION. */
  registration: ${registration},
};
`,
  );
  const env = serviceUrls(root);
  writeIfAbsent(join(dir, '.env.local'), env);
  writeIfAbsent(join(dir, '.env.local.example'), env);
}
