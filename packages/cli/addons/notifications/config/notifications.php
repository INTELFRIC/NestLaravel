<?php

return [
    'channels' => ['email', 'sms', 'in_app'],
    // "log" writes the message to the log; "twilio" sends it.
    'sms' => [
        'driver' => env('SMS_DRIVER', 'log'),
        'twilio' => ['sid' => env('TWILIO_SID'), 'token' => env('TWILIO_TOKEN'), 'from' => env('TWILIO_FROM')],
    ],
    // Plain text; {{name}} is replaced from the "data" of the request.
    'templates' => [
        'welcome' => ['subject' => 'Welcome, {{name}}', 'body' => "Hi {{name}},\n\nYour account is ready."],
        'order_shipped' => ['subject' => 'Order {{order}} is on its way', 'body' => 'Your order {{order}} has shipped.'],
    ],
];
