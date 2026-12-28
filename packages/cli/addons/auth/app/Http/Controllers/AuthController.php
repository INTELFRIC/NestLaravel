<?php

namespace App\Http\Controllers;

use App\Models\User;
use App\Support\Jwt;
use App\Support\Tokens;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Validation\Rule;
use Illuminate\Validation\Rules\Password;

class AuthController
{
    public function register(Request $request): JsonResponse
    {
        abort_unless(config('auth_service.registration'), 403, 'Registration is closed.');
        $request->merge(['email' => strtolower((string) $request->input('email'))]);
        $data = $request->validate([
            'name' => ['required', 'string', 'max:100'],
            'email' => ['required', 'email', 'max:255', 'unique:users,email'],
            'password' => ['required', Password::min(10), 'max:200'],
        ]);
        $user = User::create($data);
        $this->sendVerification($user);

        return response()->json(['data' => ['user' => $user->profile(), ...Tokens::issue($user, $request)]], 201);
    }

    public function login(Request $request): JsonResponse
    {
        $data = $request->validate([
            'email' => ['required', 'string', 'max:255'],
            'password' => ['required', 'string', 'max:200'],
            'otp' => ['nullable', 'string', 'max:10'],
            'recovery_code' => ['nullable', 'string', 'max:40'],
        ]);
        $email = strtolower($data['email']);
        $throttle = 'login:'.$email.'|'.$request->ip();
        abort_if(RateLimiter::tooManyAttempts($throttle, 5), 429, 'Too many attempts. Try again in a minute.');

        $user = User::where('email', $email)->first();
        // Hash even for unknown emails, so response time does not reveal which accounts exist.
        static $dummy;
        $correct = Hash::check($data['password'], $user?->password ?? ($dummy ??= Hash::make('not-a-password')));

        if ($user === null || ! $correct) {
            RateLimiter::hit($throttle);
            abort(401, 'These credentials do not match our records.');
        }
        if ($user->hasTwoFactor() && ! $this->passesSecondFactor($user, $data)) {
            if (filled($data['otp'] ?? null) || filled($data['recovery_code'] ?? null)) {
                RateLimiter::hit($throttle);
            }

            return response()->json(['message' => 'A two-factor code is required.', 'two_factor_required' => true], 401);
        }
        RateLimiter::clear($throttle);

        return response()->json(['data' => ['user' => $user->profile(), ...Tokens::issue($user, $request)]]);
    }

    /** Rotation: each refresh token works once. A second use means it was copied, so the whole sign-in ends. */
    public function refresh(Request $request): JsonResponse
    {
        $data = $request->validate(['refresh_token' => ['required', 'string', 'max:200']]);
        $row = DB::table('refresh_tokens')->where('token_hash', hash('sha256', $data['refresh_token']))->first();
        abort_if($row === null || $row->revoked_at !== null || now()->greaterThan($row->expires_at), 401, 'Invalid refresh token.');

        $claimed = DB::table('refresh_tokens')->where('id', $row->id)->whereNull('used_at')->update(['used_at' => now()]);
        if ($claimed !== 1) {
            Tokens::revokeFamily($row->family);
            abort(401, 'Invalid refresh token.');
        }

        return response()->json(['data' => Tokens::issue(User::findOrFail($row->user_id), $request, $row->family)]);
    }

    public function logout(Request $request): JsonResponse
    {
        Tokens::revokeFamily((string) $request->attributes->get('actor')->sessionId);

        return response()->json(null, 204);
    }

    /** Also the introspection endpoint: unlike local verification it rejects signed-out sessions at once. */
    public function me(Request $request): JsonResponse
    {
        return response()->json(['data' => $this->currentUser($request)->profile()]);
    }

    /** A new email address needs the password: whoever controls the address can reset the password. */
    public function updateProfile(Request $request): JsonResponse
    {
        $user = $this->currentUser($request);
        $request->merge(['email' => strtolower((string) $request->input('email'))]);
        $data = $request->validate([
            'name' => ['required', 'string', 'max:100'],
            'email' => ['required', 'email', 'max:255', Rule::unique('users', 'email')->ignore($user->id)],
            'password' => ['nullable', 'string', 'max:200'],
        ]);
        $moved = $data['email'] !== $user->email;
        abort_if($moved && ! Hash::check((string) ($data['password'] ?? ''), $user->password), 422, 'Enter your password to change the email address.');
        $user->forceFill(['name' => $data['name'], 'email' => $data['email']]);
        if ($moved) {
            $user->email_verified_at = null;
        }
        $user->save();
        if ($moved) {
            // Links sent to the old address stop working.
            DB::table('one_time_tokens')->where('user_id', $user->id)->delete();
            $this->sendVerification($user);
        }

        return response()->json(['data' => $user->profile()]);
    }

    public function deleteAccount(Request $request): JsonResponse
    {
        $user = $this->currentUser($request);
        $data = $request->validate(['password' => ['required', 'string', 'max:200']]);
        abort_unless(Hash::check($data['password'], $user->password), 422, 'The password is wrong.');
        // Sessions and link tokens go with the user (foreign keys cascade).
        $user->delete();

        return response()->json(null, 204);
    }

    public function forgotPassword(Request $request): JsonResponse
    {
        $data = $request->validate(['email' => ['required', 'email']]);
        // Sent after the response so that timing does not reveal whether the account exists.
        dispatch(function () use ($data) {
            if ($user = User::where('email', strtolower($data['email']))->first()) {
                $link = config('auth_service.frontend_url').'/reset-password?token='.Tokens::oneTime($user, 'reset', 60);
                Mail::raw("Reset your password (valid for 60 minutes):\n{$link}", fn ($m) => $m->to($user->email)->subject('Reset your password'));
            }
        })->afterResponse();

        return response()->json(['message' => 'If that account exists, a reset link is on its way.']);
    }

    public function resetPassword(Request $request): JsonResponse
    {
        $data = $request->validate([
            'token' => ['required', 'string', 'max:200'],
            'password' => ['required', Password::min(10), 'max:200'],
        ]);
        $user = Tokens::redeem($data['token'], 'reset');
        abort_if($user === null, 422, 'This link is invalid or has expired.');
        $user->forceFill(['password' => $data['password'], 'email_verified_at' => $user->email_verified_at ?? now()])->save();
        Tokens::revokeAll($user->id);

        return response()->json(['message' => 'Password changed. Sign in again.']);
    }

    public function verifyEmail(Request $request): JsonResponse
    {
        $data = $request->validate(['token' => ['required', 'string', 'max:200']]);
        $user = Tokens::redeem($data['token'], 'verify');
        abort_if($user === null, 422, 'This link is invalid or has expired.');
        $user->forceFill(['email_verified_at' => now()])->save();

        return response()->json(['message' => 'Email verified.']);
    }

    public function resendVerification(Request $request): JsonResponse
    {
        $user = $this->currentUser($request);
        if ($user->email_verified_at === null) {
            $this->sendVerification($user);
        }

        return response()->json(['message' => 'Sent if your email is not verified yet.']);
    }

    public function changePassword(Request $request): JsonResponse
    {
        $user = $this->currentUser($request);
        $data = $request->validate([
            'current_password' => ['required', 'string', 'max:200'],
            'password' => ['required', Password::min(10), 'max:200'],
        ]);
        abort_unless(Hash::check($data['current_password'], $user->password), 422, 'The current password is wrong.');
        $user->forceFill(['password' => $data['password']])->save();
        Tokens::revokeAll($user->id, $request->attributes->get('actor')->sessionId);

        return response()->json(['message' => 'Password changed.']);
    }

    public function sessions(Request $request): JsonResponse
    {
        $current = $request->attributes->get('actor')->sessionId;
        $rows = DB::table('refresh_tokens')->where('user_id', $this->currentUser($request)->id)
            ->whereNull('revoked_at')->whereNull('used_at')->where('expires_at', '>', now())
            ->orderByDesc('created_at')->get(['family', 'ip', 'user_agent', 'created_at']);

        return response()->json(['data' => $rows->map(fn ($r) => [
            'id' => $r->family, 'ip' => $r->ip, 'user_agent' => $r->user_agent,
            'last_active' => $r->created_at, 'current' => $r->family === $current,
        ])]);
    }

    public function revokeSession(Request $request, string $id): JsonResponse
    {
        $owned = DB::table('refresh_tokens')->where('family', $id)->where('user_id', $this->currentUser($request)->id)->exists();
        abort_unless($owned, 404);
        Tokens::revokeFamily($id);

        return response()->json(null, 204);
    }

    public function jwks(): JsonResponse
    {
        $key = openssl_pkey_get_public(Jwt::pem(config('platform.public_key')));
        abort_if($key === false, 500, 'AUTH_PUBLIC_KEY is not set.');
        $rsa = openssl_pkey_get_details($key)['rsa'];

        return response()->json(['keys' => [['kty' => 'RSA', 'alg' => 'RS256', 'use' => 'sig', 'n' => Jwt::encode($rsa['n']), 'e' => Jwt::encode($rsa['e'])]]]);
    }

    /** The signed-in user, only while their session has not been signed out. */
    private function currentUser(Request $request): User
    {
        $actor = $request->attributes->get('actor');
        $active = DB::table('refresh_tokens')->where('family', $actor->sessionId)->whereNull('revoked_at')->exists();
        abort_unless($active, 401, 'Unauthenticated.');

        return User::findOrFail($actor->userId);
    }

    private function passesSecondFactor(User $user, array $data): bool
    {
        if (filled($data['otp'] ?? null)) {
            $step = \App\Support\Totp::match($user->totp_secret, $data['otp']);
            // A code is accepted once: replaying it inside its 30 seconds fails.
            return $step !== null && User::whereKey($user->id)
                ->where(fn ($q) => $q->whereNull('totp_last_step')->orWhere('totp_last_step', '<', $step))
                ->update(['totp_last_step' => $step]) === 1;
        }
        if (filled($data['recovery_code'] ?? null)) {
            $codes = $user->recovery_codes ?? [];
            $hash = hash('sha256', $data['recovery_code']);
            if (in_array($hash, $codes, true)) {
                $user->forceFill(['recovery_codes' => array_values(array_diff($codes, [$hash]))])->save();

                return true;
            }
        }

        return false;
    }

    private function sendVerification(User $user): void
    {
        $link = config('auth_service.frontend_url').'/verify-email?token='.Tokens::oneTime($user, 'verify', 60 * 24);
        dispatch(fn () => Mail::raw("Confirm your email address:\n{$link}", fn ($m) => $m->to($user->email)->subject('Verify your email')))->afterResponse();
    }
}
