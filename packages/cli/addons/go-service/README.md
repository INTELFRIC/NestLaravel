# {{service}}-service (Go)

Internal microservice behind the gateway. Clients call `apps/api`, never this service:
`GET` and `POST /api/v1/{{service}}`.

```
main.go                 serve | outbox | consume | migrate
consumers.go            events from other services that this one handles
internal/items/         the example module: replace it with your domain
internal/gateway/       request signature check (same as the PHP services)
internal/events/        envelope, outbox, inbox, retries, dead-letter topics
internal/database/      Postgres and migrations (add numbered .sql files)
```

Rules to keep:

- Publish with `events.Publish(ctx, tx, …)` in the same transaction as the change.
- In a consumer handler, write only through the `tx` you are given, so a redelivered event changes nothing.
- Scope every query by the tenant and user from `gateway.From(ctx)`.

Delivery is at least once. Tests for it need Postgres: `TEST_DATABASE_URL=postgres://… go test ./...`
(they empty the outbox and inbox of that database, so use a throwaway one).

Not included, unlike the PHP services: sagas, event schema registry, metrics and tracing.
