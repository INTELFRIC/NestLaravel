# syntax=docker/dockerfile:1
# Image of a Rust microservice. Build context = workspace root.
FROM rust:1-bookworm AS build
ARG APP_DIR
RUN apt-get update && apt-get install -y --no-install-recommends libssl-dev libsasl2-dev
WORKDIR /build
COPY ${APP_DIR}/Cargo.toml ${APP_DIR}/Cargo.lock ./
COPY ${APP_DIR}/src ./src
COPY ${APP_DIR}/migrations ./migrations
RUN cargo build --release --locked --features kafka

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libssl3 libsasl2-2 && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/target/release/service /app/service
WORKDIR /app
USER nobody
