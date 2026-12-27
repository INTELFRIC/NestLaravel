# syntax=docker/dockerfile:1
# Image of a NestLaravel platform service (auth, media, notifications). Build context = workspace root.
FROM php:8.4-fpm-bookworm

ENV COMPOSER_ALLOW_SUPERUSER=1

RUN apt-get update && apt-get install -y --no-install-recommends \
        curl unzip nginx supervisor libpq-dev libjpeg62-turbo-dev libpng-dev libwebp-dev $PHPIZE_DEPS \
    && docker-php-ext-configure gd --with-jpeg --with-webp \
    && docker-php-ext-install -j"$(nproc)" bcmath gd opcache pcntl pdo_pgsql \
    && apt-get purge -y --auto-remove $PHPIZE_DEPS \
    && rm -rf /var/lib/apt/lists/* /etc/nginx/sites-enabled/default

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
COPY infrastructure/docker/services/php.ini /usr/local/etc/php/conf.d/99-nestlaravel.ini
COPY infrastructure/docker/services/nginx.conf /etc/nginx/sites-enabled/default
COPY infrastructure/docker/services/supervisord.conf /etc/supervisor/conf.d/supervisord.conf
COPY infrastructure/docker/services/entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# Strip CR in case the files were checked out with Windows line endings.
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh

ARG APP_DIR
WORKDIR /var/www/html
COPY ${APP_DIR}/composer.json ${APP_DIR}/composer.lock ./
RUN composer install --no-dev --no-scripts --no-autoloader --prefer-dist --no-interaction --no-progress
COPY ${APP_DIR}/ .
RUN rm -f .env && mkdir -p storage/app/private storage/framework/cache/data storage/framework/views storage/logs bootstrap/cache \
    && composer dump-autoload --optimize --no-dev --no-interaction \
    && chown -R www-data:www-data storage bootstrap/cache

EXPOSE 80
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 CMD curl -fsS http://127.0.0.1/up || exit 1
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["supervisord", "-c", "/etc/supervisor/conf.d/supervisord.conf"]
