# Changelog

All notable changes to NestLaravel are documented here. The project follows [Semantic Versioning](https://semver.org/)
and the [Keep a Changelog](https://keepachangelog.com/) format. Upgrade instructions: [UPGRADING.md](UPGRADING.md).

## [Unreleased]

## [1.5.0] — One language per project, and portals with accounts

### Added

- `--auth` on `create`, `add portals` and `generate app web`: Next.js apps with sign-in, two-factor, password reset, email confirmation, account settings, a media library and a notification inbox, on the platform services. Works with PHP, Rust and Go.
- Auth service: `PUT /auth/me` (change name and email; a new email needs the password) and `DELETE /auth/me`.
- Platform services in Rust and Go. `add auth|media|notifications` now copies the services in the workspace's language; all three versions expose the same endpoints.
- `generate service <name>` in Rust and Go workspaces creates a microservice in that language. The first one adds a gateway to `apps/api` that checks the user's access token, signs the request and forwards it to `/api/v1/<name>`.

### Changed

- Rust and Go workspaces that already have PHP platform services keep them. To switch one, delete `apps/<name>-service` and its database volume, then run `add <name>` again. Accounts do not carry over.

### Fixed

- Portals and web apps used Next.js 16.4.2, which has published security advisories; they now use 16.4.6.
- Go services: the first event on a new topic was not delivered when the broker had to create the topic, and after five attempts was marked failed.
- Generated services: the outbox and consumer containers could start before the database tables existed.

## [1.4.2] — Kafka operations commands on the gateway

### Fixed

- `outbox:status`, `kafka:health`, `dlq:list`, `events:list` and `events:check` were not registered on the gateway, so `nestlaravel <command>` failed there. `outbox:status` also handles the gateway's own outbox table. `nestlaravel update` delivers this to existing projects.

## [1.4.1] — production:check works on the gateway

### Fixed

- `production:check` always failed on the gateway: `nestlaravel:check` was not registered there. The check now also knows that the gateway keeps its own outbox, so it no longer expects the Kafka kit inbox table. `nestlaravel update` delivers this to existing projects.

## [1.4.0] — Rust and Go backends, platform services, Go microservices

### Added

- `generate service <name> --lang go`: a Go microservice behind the PHP gateway, with the same request signature check, Kafka envelope, outbox, inbox, retries and dead-letter topics as the PHP services, wired into the gateway, Nx, Docker and CI. Needs Go 1.27+ and `--db pgsql`.
- Platform services for every backend: `add auth|media|notifications` (or `create --with auth,media,notifications`). Each is a Laravel app copied into `apps/<name>-service`, run in Docker from `docker-compose.services.yml` with its own Postgres, plus a PHP, Go or Rust client in `apps/api`. Users need Docker, not PHP.
- `create --backend php|rust|go` (asked interactively when omitted in a terminal; default `php`). `rust` and `go` scaffold the official beta starter with `laravel new api --rust|--go` as the gateway and wire it into Nx, `.env` secrets, the chosen `--db`, Redis, `dev`/`test`/`lint`/`build`, a production Dockerfile and Compose stack, CI and `doctor`.
- The microservice and event generators, portals, client apps, `add tenancy` and Kafka operations remain PHP only; in Rust and Go workspaces they stop with an explanation.

### Fixed

- Gateway: a request to a service's base path (`/api/v1/orders`) was forwarded as `/api/v1/orders/orders`.
- Docker: the production image of an app using the Kafka kit kept a symlink to `packages/`, so it failed to start.

## [1.3.2] — leftover Postgres volumes

### Fixed

- `create` no longer reuses a Docker volume left by an earlier project of the same name (it kept the old Postgres password, so the first `dev` failed with "password authentication failed"). The new project gets its own Compose name and starts clean; the old volume is untouched.
- `dev` checks the gateway's Postgres credentials before migrating and, when they are rejected, stops with the exact fix (`docker compose -f docker-compose.infra.yml down -v`) instead of a Laravel stack trace.

## [1.3.1] — Postgres by default, first-run database setup

### Changed

- `create` now defaults to `--db pgsql` (use `--db sqlite` for the old default). Postgres is moved to a free host port when 5432 is taken, and generated services follow that port.

### Security

- Next.js 16.3.7 → 16.4.2 (portals and the `generate app web` template) and `source-map-js` updated to clear high-severity `npm audit` advisories.

### Fixed

- `nestlaravel dev` now prepares the database that `apps/api/.env` selects (creates the SQLite file, waits for Postgres/MySQL, runs migrations and the role seeder) before serving, so a fresh project no longer answers 500 on its first request.

## [1.3.0] — web and mobile clients from the CLI

### Added

- `nestlaravel add portals` adds the Next.js customer/admin portals to a workspace created without `--with-portals`
  (workspaces, `.env.local`, CORS, `portals: true` in `nestlaravel.json`).
- `nestlaravel generate app web|mobile [name]` scaffolds a Next.js or Flutter client in `apps/<name>` with an Nx `serve`
  target, the gateway URL and the CORS origin; recorded under `clients` in `nestlaravel.json`.

### Changed

- `nestlaravel dev` starts these clients with the API (no extra terminals) and skips a Flutter client without an SDK, or a
  Next.js client without installed dependencies, with a hint. The Flutter sample target is now `serve` (was `run`).

## [1.2.1] — API docs page

### Changed

- `create` now defaults to `--db pgsql` (use `--db sqlite` for the old default). Postgres is moved to a free host port when 5432 is taken, and generated services follow that port.

### Fixed

- `/docs/api` rendered blank: the gateway's `SecureHeaders` CSP (`default-src 'self'`) blocked the Stoplight Elements
  bundle from unpkg and the page's inline scripts/styles. The docs route now gets a policy that allows them; every other
  response keeps the strict one. Existing workspaces: copy `apps/api/app/Http/Middleware/SecureHeaders.php` (not synced
  by `nestlaravel update`).

## [1.2.0] — Postgres for new projects

### Added

- `create --db pgsql --migrate` starts the project's Postgres container when Docker is running, on the next free port if
  5432 is taken (written to `POSTGRES_PORT` and the gateway's `DB_PORT`). Stops early if a Docker volume from an
  earlier project of the same name would reject the new database password.

## [1.1.1] — install fixes

### Changed

- `create` now defaults to `--db pgsql` (use `--db sqlite` for the old default). Postgres is moved to a free host port when 5432 is taken, and generated services follow that port.

### Fixed

- `create --db pgsql|mysql` checks for the matching PHP PDO driver (`pdo_pgsql` / `pdo_mysql`) before scaffolding and names the
  `php.ini` to edit, instead of failing mid-install with "could not find driver".
- `create --migrate` checks that the database port is reachable first and prints the `docker compose` / `artisan migrate`
  commands to run, instead of a stack trace.
- `update` syncs the Kafka kit `routes/` folder (`ops.php` was missing in upgraded workspaces).
- Service template ships `pint.json` excluding the framework-published `config/kafka.php` from lint.

## [1.1.0] — production hardening & reliability

Additive and backward compatible: every new behaviour that could change a running system is **opt-in** (see
[UPGRADING.md § 1.1.0](UPGRADING.md#110--production-hardening--reliability)). What is proven and what is not:
[RELIABILITY.md](RELIABILITY.md) (guarantees ↔ tests) and [RELIABILITY-AUDIT.md](RELIABILITY-AUDIT.md) (before/after).

### Added
- **Transactional inbox** (`EventInbox::process($eventId, $handler)`, table `inbox_events`, `kafka.inbox.enabled`): dedup record and
  business writes commit or roll back together; `inbox:prune`.
- **Concurrency-safe outbox**: statuses pending/processing/published/failed, atomic claim (no double publish), exponential backoff,
  stale-claim recovery, `last_error`, DLQ copy on permanent failure, metrics; `outbox:status [--failed] [--requeue]`.
- **Consumer failure handling**: error classification (transient / fatal / poison), never acknowledges before success, DLQ failure ⇒
  no commit, commit failure tolerated, backoff on broker errors, graceful SIGTERM.
- **Event schema governance**: `EventSchema` / `EventSchemaRegistry`, `HasEventSchema`, `events:list`, `events:check` (compatibility
  gate), envelope fields `event_version`, `causation_id`, `traceparent`, `tenant_id`;
  `nestlaravel generate event <type> --service <svc> [--version N]`.
- **Sagas**: `Saga::define()->step()->compensate()`, persisted state, idempotent start/resume, timeouts, retries, reverse
  compensation, `saga:recover` ([SAGA.md](SAGA.md)).
- **Observability**: JSON log channel `nestlaravel` with correlation/trace/tenant ids and secret redaction, Prometheus `/metrics`
  (bearer token, fail closed), W3C trace propagation, optional OTLP export ([OBSERVABILITY.md](OBSERVABILITY.md)).
- **Health**: `/liveness`, `/startup`, `/readiness`, `/health`; liveness never depends on Kafka/DB/Redis; readiness only on
  `HEALTH_REQUIRED` (default database).
- **Resilience** (gateway → service): connect + total timeouts, retry policy with error classification (only safe or
  `Idempotency-Key` requests), shared-cache circuit breaker, 502/503/504 mapping without internal details.
- **Security**: HMAC secret rotation without downtime (`INTERNAL_SERVICE_SECRET_PREVIOUS`), replay protection fails closed when the
  nonce store is down.
- **Degraded modes**: `SafeCache`, `Transactions::idempotent/once`, per-session DB statement timeout.
- **Tenancy**: tenant id in every log line, strict mode for tenant-less jobs, `tenant:check` audit.
- **CLI**: `production:check` (PASS/WARN/FAIL, exit 1 on FAIL, never says "production ready"), `events:list|check`, `kafka:health`,
  `outbox:status`, `dlq:list`, `tenant:check`, `generate event`, `doctor` inspects workspace apps and pcntl.
- **Operations**: Kubernetes reference manifests (`infrastructure/k8s`, validated in CI), `stop_grace_period`, runbook,
  disaster-recovery and failure-scenario guides, a checkout **reference application** ([REFERENCE-APP.md](REFERENCE-APP.md)) and
  opt-in overhead benchmarks ([BENCHMARKS.md](BENCHMARKS.md)).
- **CI**: multi-process inbox concurrency on real PostgreSQL and MySQL, graceful-shutdown tests with pcntl on Linux,
  manifest validation.
- `nestlaravel update` migration `1.1.0`.

### Changed
- Consumer idempotency uses the inbox when `KAFKA_INBOX_ENABLED=true` (default `false` = the 1.0 cache check, unchanged).
- `docker-compose.yml` uses the structured log channel, enables the inbox and sets `stop_grace_period: 40s`.

### Changed

- `create` now defaults to `--db pgsql` (use `--db sqlite` for the old default). Postgres is moved to a free host port when 5432 is taken, and generated services follow that port.

### Fixed
- Two outbox publishers could publish the same row; the cache-based idempotency check was not atomic with the business
  transaction (duplicate effects after a crash, cache flush or concurrent duplicate).

## [1.0.0] — first public release

### Added
- **`nestlaravel` CLI** (`packages/cli`, zero runtime dependencies, Node ≥ 20.11): `create`, `generate service |
  kafka-event | kafka-topic`, `add tenancy`, `dev`, `test`, `lint`, `build`, `doctor`, `update`.
- **`nestlaravel/kafka`** package (`packages/laravel-kafka`): standard event envelope, transactional outbox
  (`messaging:outbox-publish --daemon`), hardened rdkafka producer and **new rdkafka consumer** with manual commits,
  retry/backoff, poison-message + schema-version dead-lettering, idempotent handling, graceful shutdown.
- **`nestlaravel/tenancy`** package (`packages/laravel-tenancy`): optional single-database multi-tenancy with
  cross-tenant attack tests (Eloquent, queues, Kafka, cache keys, storage paths).
- Service-to-service trust: HMAC-signed gateway → service calls (`GatewaySigner`, `VerifyGatewaySignature`),
  per-service secrets, replay protection, fail-closed services, `/ready` probe, correlation-id propagation.
- Update system with managed-file tracking, backups and idempotent migrations (`nestlaravel update`, `--adopt` for
  pre-CLI workspaces).
- Shared production Dockerfile (`infrastructure/docker/laravel.Dockerfile`: PHP 8.4, rdkafka, redis, nginx),
  `docker-build.mjs`, `lint` and `build` Nx targets on every Laravel project.
- Documentation set, GitHub Actions CI and release pipeline, clean-install E2E test.
- `laravel/mcp` declared as a dependency of `apps/api` (`routes/ai.php` referenced it but it was missing, so the MCP
  tests and endpoints failed).

### Changed
- Dev infrastructure: **Kafka KRaft** (`apache/kafka:4.0.0`) replaces Confluent + ZooKeeper; MinIO/Mailpit moved to the
  optional `tools` profile (Mailpit) or removed (MinIO); images pinned; ports bound to `127.0.0.1`; Redis requires a
  password; `docker-compose.infra.yml` is now standalone and included by `docker-compose.yml`.
- Dependencies: `laravel/framework` 13.24 → 13.34, `league/commonmark`, `league/flysystem` (security), `guzzlehttp/*`
  (via framework), Nx `^21.6` → `^23.2`; PHP minimum documented as 8.3 (tested 8.4).
- `Users` is no longer a reserved service name (`generate service users` works).
- Event envelope gains `source` (alias of `producer`) and optional `tenant_id`.
- Sanctum tokens expire after 24 h by default (`SANCTUM_TOKEN_EXPIRATION`).
- Code style: Laravel Pint applied to `apps/api`.

### Security
- **Critical** — `POST /api/auth/register` accepted a client-chosen `role`, allowing anyone to self-register as
  `platform_admin`. Now restricted to `auth.self_registration_roles` (default `customer`), enforced in the request and
  the action; regression tests added.
- **Critical** — gateway proxy routes were unauthenticated and downstream services had no authentication at all.
  Proxy now requires `auth:sanctum` + throttling and signs every call; services verify or reject (401/503).
- **High** — the outbox marked messages *published* before the broker confirmed delivery (message loss on broker
  failure). Rows are now marked only after `flush()` succeeds; delivery-report errors surface.
- **High** — dead-letter publish failures were swallowed and the offset acknowledged (message loss). Now the offset is
  not committed.
- **High** — no production Kafka consumer existed and the producer had no TLS/SASL, `acks=all` or idempotence. Added.
- **High** — vulnerable dependencies (`league/commonmark` DoS, Laravel debug-page XSS, Flysystem path check) updated;
  `composer audit` is clean.
- **Medium** — gateway forwarded the user's bearer token to internal services; `/api/gateway/services` exposed
  internal URLs unauthenticated; encoded `..`/control characters in proxied paths; redirects followed (SSRF pivot);
  auth throttling was per-IP only; missing `mcp` rate limiter caused HTTP 500s; committed default credentials
  (`secret`, `minioadmin`, a fixed `APP_KEY` in `docker-compose.test.yml`); `APP_DEBUG=true` in `.env.example`.
- **Low** — `/health` disclosed the Kafka broker address.

### Breaking changes
See [UPGRADING.md § 1.0.0](UPGRADING.md#100-first-cli-release--what-changes-for-existing-projects). In short: direct
calls to services now need the gateway signature; proxy routes require authentication; the gateway no longer
forwards bearer tokens; compose files were restructured; registration role escalation must be closed in existing
apps.

### Migration
`npx nestlaravel update --adopt --dry-run`, then `npx nestlaravel update --adopt`.

[Unreleased]: https://github.com/INTELFRIC/NestLaravel/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/INTELFRIC/NestLaravel/releases/tag/v1.0.0
