# syntax=docker/dockerfile:1
# Image of a NestLaravel platform service written in Rust. Build context = workspace root.
FROM rust:1-bookworm AS build
ARG APP_DIR
WORKDIR /build
COPY ${APP_DIR}/Cargo.toml ${APP_DIR}/Cargo.lock ./
COPY ${APP_DIR}/src ./src
COPY ${APP_DIR}/migrations ./migrations
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/target/release/service /app/service
WORKDIR /app
RUN mkdir -p storage/app/private && chown -R nobody:nogroup storage
USER nobody
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 CMD curl -fsS http://127.0.0.1/up || exit 1
CMD ["/app/service", "serve", "--host=0.0.0.0", "--port=80"]
