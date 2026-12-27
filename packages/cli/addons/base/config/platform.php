<?php

return [
    // PEM public key of the auth service (base64), used to verify access tokens without calling it.
    'public_key' => env('AUTH_PUBLIC_KEY'),
    'issuer' => env('AUTH_ISSUER', 'nestlaravel-auth'),
    // Key your backend sends as X-Api-Key. Empty means no server-to-server call is accepted.
    'service_key' => env('SERVICE_API_KEY'),
];
