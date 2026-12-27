<?php

namespace App\Http\Middleware;

use App\Support\Actor;
use Closure;
use Illuminate\Http\Request;

/** Server-to-server calls from your backend. */
class RequireServiceKey
{
    public function handle(Request $request, Closure $next): mixed
    {
        abort_unless(self::matches($request), 401, 'Unauthenticated.');
        $request->attributes->set('actor', new Actor(null, [], true));

        return $next($request);
    }

    public static function matches(Request $request): bool
    {
        $expected = (string) config('platform.service_key');

        return strlen($expected) >= 32 && hash_equals($expected, (string) $request->header('X-Api-Key'));
    }
}
