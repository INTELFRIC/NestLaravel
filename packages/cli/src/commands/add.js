import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from '../args.js';
import { requirePhp } from '../backends.js';
import { run } from '../exec.js';
import { addPortals } from '../generators/app.js';
import { copyTree, templatesDir } from '../fsx.js';
import { addPlatformServices, PLATFORM } from '../generators/platform.js';
import { c, CliError, log } from '../ui.js';
import { readManifest, requireWorkspace, validateName, writeManifest } from '../workspace.js';

export const ADD_HELP = `
Usage: nestlaravel add <feature> [options]

Features:
  auth           Accounts, tokens, email verification, password reset, 2FA
  media          Uploads, thumbnails, signed links, local or S3 storage
  notifications  Email, SMS and in-app, with templates and preferences
                 Written in the language of your backend (PHP, Go or Rust) and run in Docker; several can be
                 named at once. Run again to restore missing .env files.
  portals    The Next.js customer (:3000) and admin (:3001) portals, with CORS and an Nx "serve" target;
             "nestlaravel dev" then starts them with the API. (--skip-install skips npm install)
             With --auth: complete sign-in, account, media and notification screens on the auth, media and
             notifications services (added if missing). Works with every backend.
  tenancy    Optional multi-tenancy package (nestlaravel/tenancy): single-database tenant isolation for
             Eloquent, queued jobs, cache keys, storage paths and Kafka events.

Options:
  --auth             With "portals": the full account, media and notification screens
  --service <name>   Service(s) to install into (repeatable via comma list; "api" = gateway). Default: all services.
  --skip-install     Copy the package but do not run composer
`;

export async function add(argv) {
  const { positionals, flags } = parseArgs(argv, { boolean: ['skip-install', 'auth', 'help'], alias: { h: 'help' } });
  const feature = positionals[0];
  if (flags.help || !feature) return void console.log(ADD_HELP);
  const platform = Object.hasOwn(PLATFORM, feature);
  if (!platform && feature !== 'tenancy' && feature !== 'portals') {
    throw new CliError(`Unknown feature "${feature}". Available: ${Object.keys(PLATFORM).join(', ')}, portals, tenancy`);
  }

  const root = requireWorkspace();
  if (platform) return addPlatformServices(root, positionals, flags);
  if (flags.auth && feature !== 'portals') throw new CliError('--auth goes with "add portals". To add only the service: nestlaravel add auth');
  // Portals with --auth use the platform services, which every backend has.
  if (!(feature === 'portals' && flags.auth)) requirePhp(root, `add ${feature}`);
  if (feature === 'portals') return addPortals(root, flags);
  const manifest = readManifest(root);

  const requested = flags.service
    ? String(flags.service).split(',').map((s) => (s === 'api' ? 'api' : validateName(s, { kind: 'service name' })))
    : manifest.services ?? [];
  if (requested.length === 0) throw new CliError('No services to install into. Create one first: nestlaravel generate service <name>');

  const pkgDir = join(root, 'packages', 'laravel-tenancy');
  if (!existsSync(pkgDir)) {
    log.step('Adding packages/laravel-tenancy');
    copyTree(join(templatesDir(), 'optional', 'laravel-tenancy'), pkgDir);
  }

  for (const name of requested) {
    const dir = name === 'api' ? 'api' : `${name}-service`;
    const app = join(root, 'apps', dir);
    if (!existsSync(join(app, 'composer.json'))) throw new CliError(`apps/${dir} not found.`);
    log.step(`Installing nestlaravel/tenancy into apps/${dir}`);
    // The Kafka kit is a path repository in services; tenancy declares it as a dev suggestion only.
    await run('composer', ['config', 'repositories.nestlaravel-tenancy', 'path', '../../packages/laravel-tenancy', '--no-interaction'], { cwd: app });
    if (!flags['skip-install']) {
      await run('composer', ['require', 'nestlaravel/tenancy:@dev', '--no-interaction', '--no-progress'], { cwd: app });
    }
  }

  manifest.features = [...new Set([...(manifest.features ?? []), 'tenancy'])];
  writeManifest(root, manifest);

  log.ok('Tenancy installed. Finish the integration (once per service):');
  log.info(`
  1. Migrations: add ${c.bold('$table->tenantId();')} to every tenant-owned table.
  2. Models:     ${c.bold('use NestLaravel\\Tenancy\\Concerns\\BelongsToTenant;')}  (scopes queries, stamps + protects tenant_id)
  3. Routes:     add ${c.bold('NestLaravel\\Tenancy\\Http\\Middleware\\IdentifyTenant::class')} AFTER VerifyGatewaySignature.
  4. Gateway:    the user model needs a ${c.bold('tenant_id')} attribute; the gateway signs it into every service call.
  5. Kafka:      wrap consumers with ${c.bold('NestLaravel\\Tenancy\\Kafka\\TenantAwareHandler')}; events get tenant_id automatically.
  6. Cache/files: use TenantContext::cacheKey() / TenantContext::path().

  Docs: docs/MULTI-TENANCY.md  ·  Tests: packages/laravel-tenancy/tests (cross-tenant access attempts)
`);
}
