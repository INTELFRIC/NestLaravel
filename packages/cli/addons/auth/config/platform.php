<?php

return [
    'private_key' => env('AUTH_PRIVATE_KEY'),
    'public_key' => env('AUTH_PUBLIC_KEY'),
    'issuer' => env('AUTH_ISSUER', 'nestlaravel-auth'),
    'service_key' => env('SERVICE_API_KEY'),
];
