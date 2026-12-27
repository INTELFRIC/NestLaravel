<?php

return [
    'auth' => ['url' => env('PLATFORM_AUTH_URL', 'http://127.0.0.1:8101')],
    'media' => ['url' => env('PLATFORM_MEDIA_URL', 'http://127.0.0.1:8102'), 'key' => env('PLATFORM_MEDIA_KEY')],
    'notifications' => ['url' => env('PLATFORM_NOTIFICATIONS_URL', 'http://127.0.0.1:8103'), 'key' => env('PLATFORM_NOTIFICATIONS_KEY')],
];
