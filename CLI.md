# CLI reference

```bash
npx nestlaravel <command> [options]        # no install needed
npm i -D nestlaravel                       # or per-project (create adds it for you)
```

| Command | What it does |
|---------|--------------|
| `create <name>` | New workspace. `--backend php|rust|go` (see [Backends](#backends)), `--db pgsql|sqlite|mysql` (default `pgsql`)\|pgsql\|mysql`, `--with-portals`, `--auth` ([portals with accounts](FRONTEND.md#portals-with-accounts-media-and-notifications)), `--migrate`, `--skip-install`, `--skip-git`, `--skip-validate`, `-y` |
| `generate service <name>` | New microservice in your backend's language: PHP (see [MICROSERVICES.md](MICROSERVICES.md)), [Rust or Go](#rust-and-go-microservices). `--lang go` in a PHP workspace. `--port N`, `--force`, `--skip-install` |
| `generate event <type>` | **Schema-governed** event (recommended, 1.1+): class with an `EventSchema`, registered in `config/kafka.php` `events`. `--service <svc>` (services only), `--version N` (a new version is a new class `OrderCreatedV2`, published versions stay untouched), `--force` |
| `generate kafka-event <type>` | Domain event class (+ `--consumer` handler). `--service <svc>` (use `api` for the gateway) |
| `generate kafka-topic <name>` | Registers a topic in `config/kafka.php` and `.env.example`. `--service <svc>`, `--create` (creates it + `.dlq` on the dev broker) |
| `generate app web\|mobile [name]` | Scaffolds a Next.js (`web`, ports 3002+) or Flutter (`mobile`, port 8090) client in `apps/<name>` with a `project.json` **`serve`** target, the gateway URL and the CORS origin; recorded in `nestlaravel.json` → `clients`. `--port N`, `--auth` (web), `--force`, `--skip-install` (see [FRONTEND.md](FRONTEND.md)) |
| `add portals` | Adds the Next.js customer (:3000) and admin (:3001) portals to a workspace created without `--with-portals` (CORS + workspaces + `serve` targets). `--auth`: [account, media and notification screens](FRONTEND.md#portals-with-accounts-media-and-notifications), any backend. `--skip-install` |
| `add auth\|media\|notifications` | Ready-made [platform services](#platform-services) written in your backend's language. Several can be named at once; run again to restore missing `.env` files. `--skip-install` |
| `add tenancy` | Installs the multi-tenancy package ([MULTI-TENANCY.md](MULTI-TENANCY.md)). `--service a,b` |
| `dev` | Starts Kafka/Postgres/Redis (Docker), prepares the gateway database named in `apps/api/.env` (SQLite file, wait for Postgres/MySQL, `migrate` + role seed — no first-run 500), then serves every app with a `serve` target via Nx: API, services, portals and web/mobile clients (a Flutter client is skipped with a hint when the SDK is missing; a Next.js client when `npm install` is pending). `--no-infra`, `--docker` (full containerised stack) |
| `test` / `lint` | `nx run-many -t test\|lint`. `--affected`, `--project <name>`, extra Nx args after `--` |
| `build` | Production Docker images via Nx. `--tag 1.2.3`, `--registry ghcr.io/acme` |
| `doctor` | Verifies Node, npm, PHP (+ extensions), Composer, Git, Docker, php-rdkafka, pcntl (graceful shutdown) and, inside a workspace, each app's `.env`, `APP_KEY`, signing secret length and dependencies |
| `production:check` | Runs `php artisan nestlaravel:check` in every app plus workspace checks; prints **PASS / WARN / FAIL**; exit 1 on any FAIL. `--service <name>`, `--json`. A clean result means "no known misconfiguration", not "production ready" |
| `events:list` / `events:check` | Registered events, versions and required fields / fails when a version newly requires a field the previous one did not guarantee |
| `kafka:health` | Broker connectivity probe (no secrets in the output) |
| `outbox:status` | Outbox counts, oldest pending age, failed rows. `--failed`, `--requeue` (put failed rows back to pending), `--json` |
| `dlq:list [topic]` | Peek dead-lettered messages without consuming them. `--limit`, `--json` |
| `tenant:check` | Audits models/tables for tenant-isolation gaps (needs `nestlaravel add tenancy`) |
| `update` | Safe upgrade of an existing workspace. `--dry-run`, `--adopt`, `--allow-major`, `-y` |

The operate commands (`production:check`, `events:*`, `kafka:health`, `outbox:status`, `dlq:list`, `tenant:check`) forward to `php artisan` in one app (`--service orders`) or in every app; any other option is passed through.

Aliases: `new`=`create`, `g`/`gen`=`generate`, `serve`=`dev`, `upgrade`=`update`.
Equivalent Nx usage works everywhere: `npx nx test orders-service`, `npx nx serve api`, `npx nx graph`.

> **Web and mobile apps:** `generate app web|mobile` (Next.js / Flutter) and `add portals` scaffold and wire them.
> Other stacks (React/Vite, Vue, HTML/JS, Electron, …): create them with the framework's own tool and connect them
> to the gateway — step-by-step in [FRONTEND.md](FRONTEND.md).

## Backends

`create` asks which Laravel framework runs the gateway in `apps/api`, or takes `--backend`.

| | `php` (default) | `rust` (beta) | `go` (beta) |
|---|---|---|---|
| Scaffolded from | NestLaravel templates | `laravel new api --rust` | `laravel new api --go` |
| Needs | PHP 8.3+, Composer | Rust 1.99+ | Go 1.27+ |
| `create`, `dev`, `test`, `lint`, `build`, `doctor` | yes | yes | yes |
| Infrastructure | Postgres, Redis, Kafka | Postgres, Redis (Kafka with the first service) | Postgres, Redis (Kafka with the first service) |
| [Microservices](#rust-and-go-microservices) (`generate service`) | yes | yes, in Rust | yes, in Go |
| `generate event`, `generate kafka-*`, tenancy | yes | no | no |
| [Platform services](#platform-services) (auth, media, notifications) | yes | yes | yes |
| [Portals with accounts](FRONTEND.md#portals-with-accounts-media-and-notifications) (`--auth`) | yes | yes | yes |
| Gateway-login portals, mobile app, `production:check` | yes | no | no |

Rust and Go also need a Laravel CLI that offers `laravel new --rust` / `--go`, and Node.js 22.18+, 24.11+ or 26+.
`test` needs a running database (`dev` or `docker compose -f docker-compose.infra.yml up -d` starts it).
The starters are pre-1.0, so their APIs can change between releases.

## Rust and Go microservices

A service is written in the workspace's language: Rust in a Rust workspace, Go in a Go workspace, PHP in a PHP
workspace. It needs Postgres (the default).

```bash
npx nestlaravel generate service stock     # in a Rust or Go workspace
npx nestlaravel dev
```

A PHP workspace can also write one in Go, with `--lang go`.

These are plain Rust (`axum`, `sqlx`, `rdkafka`) and plain Go (`net/http`, `pgx`, `kafka-go`), not the Laravel
starters. Clients call the gateway at `/api/v1/stock`, and the service accepts only requests the gateway signed.

In a Rust or Go workspace the gateway is your app in `apps/api`: the first service adds `src/gateway.rs` or
`gateway/gateway.go` to it, two routes, and the [auth service](#platform-services). Callers send an access token from
the auth service (`Authorization: Bearer …`); the gateway checks it and tells the service who the user is.

| Same as a PHP service | Not included |
|---|---|
| Request signature, replay protection, secret rotation | Sagas |
| Event envelope, outbox, inbox, retries, dead-letter topics | Event schema registry (`generate event`) |
| Own database, Docker containers, `dev`, `test`, `lint`, `build` | Metrics and tracing, `production:check`, `events:*` / `outbox:status` / `dlq:list` |

In development `dev` serves HTTP only. Set `KAFKA_ENABLED=true` in the service's `.env` and run
`npx nx run stock-service:outbox` (and `:consume`) to move events. The Compose stack runs both as containers.
Kafka in Rust builds `librdkafka`, which needs Linux or macOS (the containers have it).
In Go, `go test ./...` skips the delivery tests unless `TEST_DATABASE_URL` points at a throwaway Postgres.

## Platform services

```bash
npx nestlaravel add auth media notifications            # existing workspace
npx nestlaravel create shop --backend go --with auth    # or at creation
npx nestlaravel dev                                     # builds and starts them (Docker)
```

The services are written in the workspace's language: Rust, Go or PHP (Laravel). All three expose the same endpoints.

| Service | Port | What it does |
|---|---|---|
| `auth` | 8101 | Registration, sign-in, rotating refresh tokens, email verification, password reset, TOTP two-factor, sessions, roles |
| `media` | 8102 | Uploads checked by content, image thumbnails, private/public files, signed links, local or S3 storage |
| `notifications` | 8103 | Email, SMS (Twilio) and in-app inbox, templates, preferences, idempotent sends, retries |

`media` and `notifications` need `auth`, which is added with them. Outgoing mail is caught at http://localhost:8125.

- The code is copied into `apps/<name>-service` and is yours. `nestlaravel update` does not change it.
- Each service's `README.md` lists its endpoints.
- Browsers and mobile apps sign in against `auth` directly and send the access token to the other services and to your backend.
- Your backend uses the client in `apps/api` (`Infrastructure/Platform/` for PHP, `platform/` for Go, `src/platform.rs` for Rust).
  In a PHP workspace these services are separate from the gateway's own Sanctum login and its users.
- `.env` files are not committed. After cloning, run `nestlaravel add auth` to create new ones; new signing keys sign everyone out.
- The Compose file and ports are for development. For production set a real SMTP provider, `APP_ENV=production`,
  `AUTH_PUBLIC_URL` / `MEDIA_PUBLIC_URL`, `CORS_ALLOWED_ORIGINS`, `APP_FRONTEND_URL`, and put a TLS proxy in front
  (set `TRUSTED_PROXIES`, otherwise rate limits see only the proxy).

## Examples

```bash
npx nestlaravel create shop --db pgsql --migrate
cd shop
npx nestlaravel generate service orders
npx nestlaravel generate service payments --port 8055
npx nestlaravel generate kafka-topic order-events --service orders --create
npx nestlaravel generate kafka-event order.created --service orders --consumer
npx nestlaravel test --affected
IMAGE_TAG=1.0.0 npx nestlaravel build --registry ghcr.io/acme
```

## Exit codes and safety

* Non-zero on any failed step; errors name the command that failed.
* Names are validated (`^[a-z][a-z0-9-]*$`), never interpolated into a shell; Windows `cmd.exe` arguments are quoted
  and refused if they contain `%` or newlines.
* Generators refuse to overwrite without `--force`; `update` backs up everything it changes and never edits user code
  ([UPGRADING.md](UPGRADING.md)).

## Environment variables

| Variable | Effect |
|----------|--------|
| `NO_COLOR` | disable colours |
| `NESTLARAVEL_DEBUG=1` | print stack traces |
| `IMAGE_TAG`, `REGISTRY` | image name for `build` (or `--tag/--registry`) |
| `NESTLARAVEL_CLI_SPEC` | (testing) devDependency spec written into new projects, e.g. `file:./nestlaravel.tgz` |
