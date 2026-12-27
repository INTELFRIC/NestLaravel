<?php

return [
    'access_ttl' => (int) env('ACCESS_TOKEN_MINUTES', 15),
    'refresh_ttl' => (int) env('REFRESH_TOKEN_DAYS', 30),
    'registration' => (bool) env('AUTH_REGISTRATION', true),
    // Links in emails point at your frontend, which posts the token back to the API.
    'frontend_url' => rtrim((string) env('APP_FRONTEND_URL', 'http://localhost:3000'), '/'),
];
