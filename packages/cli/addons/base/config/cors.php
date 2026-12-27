<?php

return [
    'paths' => ['api/*'],
    'allowed_methods' => ['*'],
    // Browser origins that may call this service. Never "*" in production.
    'allowed_origins' => array_filter(explode(',', (string) env('CORS_ALLOWED_ORIGINS', ''))),
    'allowed_origins_patterns' => [],
    'allowed_headers' => ['*'],
    'exposed_headers' => [],
    'max_age' => 0,
    'supports_credentials' => false,
];
