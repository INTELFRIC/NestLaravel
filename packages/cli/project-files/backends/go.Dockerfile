# syntax=docker/dockerfile:1
# Production image for the Laravel Go gateway. Build context = workspace root.
FROM node:24-bookworm-slim AS assets
WORKDIR /build
COPY apps/api/package.json apps/api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/api/ .
RUN npm run build

FROM golang:1.27-bookworm AS build
WORKDIR /build
COPY apps/api/go.mod apps/api/go.sum ./
RUN go mod download
COPY apps/api/ .
RUN go build -trimpath -o /out/app .

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /srv/app
COPY --from=build /out/app ./app
# Code, views and translations are embedded in the binary; only public/ and storage/ sit next to it.
COPY --from=assets /build/public ./public
RUN mkdir -p storage/app storage/logs storage/framework && chown -R www-data:www-data storage
USER www-data
EXPOSE 8000
# Production answers only the APP_URL host, so the probe names it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD curl -fsS -H "Host: $(echo "$APP_URL" | sed -E 's#^[a-z]+://([^/:]+).*#\1#')" http://127.0.0.1:8000/up || exit 1
CMD ["./app"]
