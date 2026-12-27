<?php

namespace App\Http\Middleware;

use App\Support\Actor;
use App\Support\Jwt;
use Closure;
use Illuminate\Http\Request;

/** Accepts a Bearer access token issued by the auth service. */
class AuthenticateToken
{
    public function handle(Request $request, Closure $next): mixed
    {
        $actor = self::actor($request);
        abort_if($actor === null, 401, 'Unauthenticated.');
        $request->attributes->set('actor', $actor);

        return $next($request);
    }

    public static function actor(Request $request): ?Actor
    {
        $claims = Jwt::verify(
            (string) $request->bearerToken(),
            Jwt::pem(config('platform.public_key')),
            (string) config('platform.issuer'),
        );

        return $claims === null ? null : new Actor((string) $claims['sub'], (array) ($claims['roles'] ?? []), false, $claims['sid'] ?? null);
    }
}
