<?php

use App\Http\Middleware\AuthenticateToken;
use App\Http\Middleware\AuthenticateTokenOrKey;
use App\Http\Middleware\RequireServiceKey;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Request;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware): void {
        $middleware->alias([
            'token' => AuthenticateToken::class,
            'token.or.key' => AuthenticateTokenOrKey::class,
            'service.key' => RequireServiceKey::class,
        ]);
        // Set TRUSTED_PROXIES when a reverse proxy sits in front, so rate limits see the real client IP.
        if ($proxies = env('TRUSTED_PROXIES')) {
            $middleware->trustProxies(at: explode(',', $proxies));
        }
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(fn (Request $request) => $request->is('api/*') || $request->expectsJson());
    })->create();
