import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError } from './ui.js';
import { MANIFEST } from './versions.js';

/** The gateway in apps/api can be any of the Laravel frameworks. PHP carries the whole NestLaravel platform. */
export const BACKENDS = {
  php: { label: 'PHP', title: 'Laravel PHP (stable; microservices, Kafka, portals)' },
  rust: { label: 'Rust', title: 'Laravel Rust (beta; app, services and microservices in Rust)' },
  go: { label: 'Go', title: 'Laravel Go (beta; app, services and microservices in Go)' },
};

/** Workspaces created before the choice existed have no `backend` key: they are PHP. */
export function backendOf(root) {
  const file = join(root, MANIFEST);
  return (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).backend) || 'php';
}

export const isNative = (backend) => backend === 'rust' || backend === 'go';

/** Stop a PHP-only feature early instead of writing PHP files into a Rust or Go workspace. */
export function requirePhp(root, feature) {
  const backend = backendOf(root);
  if (!isNative(backend)) return;
  throw new CliError(
    `"${feature}" needs the PHP backend. This workspace uses Laravel ${BACKENDS[backend].label}, ` +
      'which does not have the NestLaravel PHP Kafka kit or portal API.',
  );
}

/** How to run an app command (migrate, queue:work, …) without depending on the `laravel` CLI. */
export const appCommand = (backend, args) =>
  backend === 'rust' ? ['cargo', ['run', '--quiet', '--', ...args]] : ['go', ['run', '.', ...args]];
