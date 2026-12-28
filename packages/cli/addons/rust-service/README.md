# {{service}}-service (Rust)

Internal microservice behind the gateway. Clients call `apps/api`, never this service:
`GET` and `POST /api/v1/{{service}}`.

```
src/main.rs        serve | outbox | consume | migrate
src/items.rs       the example module: replace it with your domain
src/consumers.rs   events from other services that this one handles
src/gateway.rs     request signature check (same as the PHP and Go services)
src/events.rs      envelope and outbox
src/kafka.rs       publisher, consumer, retries, dead-letter topics
migrations/        numbered .sql files, listed in src/main.rs
```

Rules to keep:

- Publish with `events::publish(&mut tx, …)` in the same transaction as the change.
- In a consumer handler, write only through the `tx` you are given, so a redelivered event changes nothing.
- Scope every query by the tenant and user in `Identity`.

Delivery is at least once. Kafka support compiles librdkafka, so it is a cargo feature: the Docker image
enables it, and on Linux or macOS `cargo run --features kafka -- outbox` runs it locally.

Not included, unlike the PHP services: sagas, event schema registry, metrics and tracing.
