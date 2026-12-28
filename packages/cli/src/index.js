import { parseArgs } from './args.js';
import { backendOf, BACKENDS, isNative, requirePhp } from './backends.js';
import { add, ADD_HELP } from './commands/add.js';
import { create, CREATE_HELP } from './commands/create.js';
import { update, UPDATE_HELP } from './commands/update.js';
import { build, dev, lint, test } from './commands/tasks.js';
import { forward, OPS_COMMANDS, productionCheck } from './commands/ops.js';
import { checkRequirements, checkWorkspace, printRequirements } from './doctor.js';
import { generateApp } from './generators/app.js';
import { generateEvent } from './generators/event.js';
import { generateKafkaEvent, generateKafkaTopic } from './generators/kafka.js';
import { generateService } from './generators/service.js';
import { generateNativeService } from './generators/native-service.js';
import { c, CliError, log } from './ui.js';
import { FRAMEWORK_VERSION, RUNTIME } from './versions.js';
import { findWorkspace, requireWorkspace } from './workspace.js';

const HELP = `
${c.bold('NestLaravel')} ${FRAMEWORK_VERSION} — Nx + Laravel microservices + Kafka

${c.bold('Usage')}  nestlaravel <command> [options]

${c.bold('Project')}
  create <name>                       Create a new workspace         (--backend php|rust|go)
  generate service <name>             New microservice in your backend's language, wired into the gateway
  generate event <type>               Schema-governed event           (--service <svc> [--version N])
  generate kafka-event <type>         Plain domain event              (--service <svc> [--consumer])
  generate kafka-topic <name>         Register a Kafka topic          (--service <svc> [--create])
  generate app web|mobile [name]      Next.js or Flutter client      (Nx serve target, gateway URL, CORS)
  add auth|media|notifications        Ready-made services for any backend (Docker)
  add portals [--auth]                Add the Next.js customer + admin portals (--auth: full account screens)
  add tenancy                         Install the multi-tenancy package

${c.bold('Develop')}
  dev                                 Start Kafka/Postgres/Redis (Docker) and serve every app
                                      (--no-infra to skip Docker, --docker for the full containerised stack)
  test | lint                         Run via Nx across all apps     (--affected, --project <name>)
  build                               Build production Docker images (--tag, --registry)

${c.bold('Operate')}   (run inside the workspace; --service <name> picks one app, default all)
  production:check                    PASS/WARN/FAIL audit of the effective configuration (exit 1 on FAIL)
  events:list | events:check          Registered events / schema-compatibility check
  kafka:health                        Broker connectivity probe
  outbox:status                       Outbox backlog, oldest pending, failed rows
  dlq:list [topic]                    Peek dead-lettered messages
  tenant:check                        Tenant-isolation audit (models vs tenant_id tables)

${c.bold('Maintain')}
  doctor                              Check Node/PHP/Composer/Docker and workspace apps
  update                              Upgrade the workspace safely   (--dry-run first)

Rust and Go backends (beta) support create, generate service, add auth|media|notifications, dev, test, lint, build
and doctor.
Run "nestlaravel <command> --help" for details. Requires Node >= ${RUNTIME.node.min}, PHP >= ${RUNTIME.php.min}, Composer >= ${RUNTIME.composer.min}.
`;

const GENERATE_HELP = `
Usage: nestlaravel generate <generator> <name> [options]

  service <name> [--lang php|go] [--port N] [--force] [--skip-install]
      Written in the backend's language (PHP, Go or Rust). --lang go is an extra option for PHP workspaces.
  event <domain.entity.action> --service <svc> [--version N] [--force]
  kafka-event <domain.entity.action> --service <svc> [--consumer] [--force]
  kafka-topic <name> --service <svc> [--create] [--partitions N]
  app <web|mobile> [name] [--port N] [--auth] [--force] [--skip-install]
      --auth (web): sign-in, account, media and notification screens on the platform services. Any backend.

Aliases: g, gen. Service names are lowercase (e.g. payments); "users" works too.
`;

export async function main(argv) {
  const [command, ...rest] = argv;

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;

    case '--version':
    case '-v':
    case 'version':
      console.log(FRAMEWORK_VERSION);
      return 0;

    case 'create':
    case 'new':
      await create(rest);
      return 0;

    case 'generate':
    case 'gen':
    case 'g': {
      const { positionals, flags } = parseArgs(rest, { boolean: ['force', 'consumer', 'create', 'skip-install', 'auth', 'help'], alias: { h: 'help' } });
      const [what, name] = positionals;
      if (flags.help || !what) {
        console.log(GENERATE_HELP);
        return 0;
      }
      const root = requireWorkspace();
      const backend = backendOf(root);
      // Services are written in the workspace's language; the event and app generators are PHP only.
      if (what !== 'service' && !(what === 'app' && flags.auth)) requirePhp(root, `generate ${what}`);
      if (!name && what !== 'app') throw new CliError(`Missing name. Example: nestlaravel generate ${what} ${what === 'service' ? 'payments' : what === 'event' || what === 'kafka-event' ? 'user.created --service users' : 'user-events --service users'}`);
      if (what === 'app') {
        const [, kind, appName] = positionals;
        if (!kind) throw new CliError('Missing app type. Example: nestlaravel generate app mobile');
        await generateApp(root, kind, appName, flags);
      } else if (what === 'service') {
        const lang = flags.lang ?? backend;
        if (isNative(backend) && lang !== backend) throw new CliError(`This workspace is ${BACKENDS[backend].label}: its services are too (drop --lang).`);
        if (lang !== 'php' && lang !== backend && lang !== 'go') throw new CliError('--lang must be php or go.');
        if (lang === 'php') await generateService(root, name, flags);
        else await generateNativeService(root, name, flags, lang);
      }
      else if (what === 'event') await generateEvent(root, name, flags);
      else if (what === 'kafka-event') await generateKafkaEvent(root, name, flags);
      else if (what === 'kafka-topic') await generateKafkaTopic(root, name, flags);
      else throw new CliError(`Unknown generator "${what}". Available: service, event, kafka-event, kafka-topic, app`);
      return 0;
    }

    case 'add':
      await add(rest);
      return 0;

    case 'dev':
    case 'serve':
      await dev(rest);
      return 0;

    case 'build':
      await build(rest);
      return 0;

    case 'test':
      await test(rest);
      return 0;

    case 'lint':
      await lint(rest);
      return 0;

    case 'update':
    case 'upgrade':
      await update(rest);
      return 0;

    case 'doctor': {
      log.info(`\n${c.bold('NestLaravel doctor')}\n`);
      const workspace = findWorkspace();
      const backend = workspace ? backendOf(workspace) : 'php';
      const failed = printRequirements(checkRequirements({ needDocker: false, backend }));
      if (workspace) {
        log.info(`\n${c.bold('Workspace')} ${c.dim(workspace)}`);
        printRequirements(checkWorkspace(workspace));
        log.info(c.dim('\n  Runtime configuration audit: nestlaravel production:check'));
      }
      log.blank();
      if (failed.length) {
        log.error(`${failed.length} required check(s) failed.`);
        return 1;
      }
      log.ok('Your machine is ready for NestLaravel.');
      return 0;
    }

    case 'production:check':
      return productionCheck(rest);

    default:
      if (OPS_COMMANDS[command]) return forward(command, rest);
      log.error(`Unknown command "${command}".`);
      console.log(HELP);
      return 1;
  }
}

export { CREATE_HELP, UPDATE_HELP, ADD_HELP };
