# syntax=docker/dockerfile:1
# Image of a NestLaravel platform service written in Go. Build context = workspace root.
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
RUN mkdir -p storage/app/private && chown -R nobody:nogroup storage
USER nobody
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 CMD curl -fsS http://127.0.0.1/up || exit 1
CMD ["/app/service", "serve", "--host=0.0.0.0", "--port=80"]
