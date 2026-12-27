<?php

return [
    'disk' => env('MEDIA_DISK', 'local'),
    // Keep below upload_max_filesize (64M in the service image).
    'max_kb' => (int) env('MEDIA_MAX_KB', 10240),
    // Detected from the file content, never from the name. HTML and SVG are left out: they can run scripts.
    'types' => [
        'image/jpeg' => 'jpg',
        'image/png' => 'png',
        'image/gif' => 'gif',
        'image/webp' => 'webp',
        'application/pdf' => 'pdf',
        'text/plain' => 'txt',
        'text/csv' => 'csv',
        'audio/mpeg' => 'mp3',
        'video/mp4' => 'mp4',
        'application/zip' => 'zip',
    ],
    'thumbnail_size' => 320,
    'signed_url_minutes' => 10,
];
