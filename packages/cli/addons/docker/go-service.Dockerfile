# syntax=docker/dockerfile:1
# Image of a Go microservice. Build context = workspace root.
FROM golang:1.27-bookworm AS build
ARG APP_DIR
WORKDIR /build
COPY ${APP_DIR}/go.mod ${APP_DIR}/go.sum ./
RUN go mod download
COPY ${APP_DIR}/ .
RUN CGO_ENABLED=0 go build -trimpath -o /out/service .

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/service /app/service
WORKDIR /app
USER nobody
