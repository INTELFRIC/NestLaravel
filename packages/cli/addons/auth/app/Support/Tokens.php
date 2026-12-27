<?php

namespace App\Support;

use App\Models\User;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

/** Access tokens (short-lived JWT) and rotating refresh tokens. Only hashes are stored. */
final class Tokens
{
    public static function issue(User $user, Request $request, ?string $family = null): array
    {
        $family ??= (string) Str::uuid();
        $refresh = Str::random(64);
        $now = now();

        DB::table('refresh_tokens')->insert([
            'user_id' => $user->id,
            'family' => $family,
            'token_hash' => hash('sha256', $refresh),
            'ip' => $request->ip(),
            'user_agent' => Str::limit((string) $request->userAgent(), 250, ''),
            'expires_at' => $now->copy()->addDays(config('auth_service.refresh_ttl')),
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        $ttl = config('auth_service.access_ttl') * 60;

        return [
            'token_type' => 'Bearer',
            'access_token' => Jwt::sign([
                'iss' => config('platform.issuer'),
                'aud' => Jwt::AUDIENCE,
                'sub' => $user->id,
                'sid' => $family,
                'email' => $user->email,
                'roles' => $user->roles,
                'iat' => $now->getTimestamp(),
                'exp' => $now->getTimestamp() + $ttl,
            ], Jwt::pem(config('platform.private_key'))),
            'expires_in' => $ttl,
            'refresh_token' => $refresh,
        ];
    }

    public static function revokeFamily(string $family): void
    {
        DB::table('refresh_tokens')->where('family', $family)->whereNull('revoked_at')->update(['revoked_at' => now()]);
    }

    public static function revokeAll(string $userId, ?string $except = null): void
    {
        DB::table('refresh_tokens')->where('user_id', $userId)->whereNull('revoked_at')
            ->when($except, fn ($q) => $q->where('family', '!=', $except))
            ->update(['revoked_at' => now()]);
    }

    public static function oneTime(User $user, string $purpose, int $minutes): string
    {
        $token = Str::random(64);
        DB::table('one_time_tokens')->where('user_id', $user->id)->where('purpose', $purpose)->delete();
        DB::table('one_time_tokens')->insert([
            'user_id' => $user->id,
            'purpose' => $purpose,
            'token_hash' => hash('sha256', $token),
            'expires_at' => now()->addMinutes($minutes),
        ]);

        return $token;
    }

    /** Spend a link token. The delete decides the winner when it is used twice at once. */
    public static function redeem(string $token, string $purpose): ?User
    {
        $query = DB::table('one_time_tokens')->where('token_hash', hash('sha256', $token))->where('purpose', $purpose);
        $row = (clone $query)->first();
        if ($row === null || $query->delete() !== 1 || now()->greaterThan($row->expires_at)) {
            return null;
        }

        return User::find($row->user_id);
    }
}
