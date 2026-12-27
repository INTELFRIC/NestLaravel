<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;

class AuthenticateTokenOrKey
{
    public function handle(Request $request, Closure $next): mixed
    {
        return RequireServiceKey::matches($request)
            ? app(RequireServiceKey::class)->handle($request, $next)
            : app(AuthenticateToken::class)->handle($request, $next);
    }
}
