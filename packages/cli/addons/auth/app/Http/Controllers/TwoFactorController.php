<?php

namespace App\Http\Controllers;

use App\Models\User;
use App\Support\Totp;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Str;

class TwoFactorController
{
    /** Step 1: a new secret to scan. Two-factor is not active until a code from it is confirmed. */
    public function setup(Request $request): JsonResponse
    {
        $user = $this->confirmed($request);
        abort_if($user->hasTwoFactor(), 409, 'Two-factor authentication is already on.');
        $secret = Totp::secret();
        $user->forceFill(['totp_secret' => $secret])->save();
        $label = rawurlencode(config('app.name').':'.$user->email);

        return response()->json(['data' => [
            'secret' => $secret,
            'otpauth_url' => "otpauth://totp/{$label}?secret={$secret}&issuer=".rawurlencode(config('app.name')),
        ]]);
    }

    public function confirm(Request $request): JsonResponse
    {
        $data = $request->validate(['otp' => ['required', 'string', 'max:10']]);
        $user = User::findOrFail($request->attributes->get('actor')->userId);
        abort_if($user->totp_secret === null || $user->hasTwoFactor(), 409, 'Start the setup first.');
        $step = Totp::match($user->totp_secret, $data['otp']);
        abort_if($step === null, 422, 'That code is not valid.');

        $codes = array_map(fn () => Str::random(10), range(1, 8));
        $user->forceFill([
            'totp_confirmed_at' => now(),
            'totp_last_step' => $step,
            'recovery_codes' => array_map(fn ($c) => hash('sha256', $c), $codes),
        ])->save();

        // Shown once; only hashes are kept.
        return response()->json(['data' => ['recovery_codes' => $codes]]);
    }

    public function disable(Request $request): JsonResponse
    {
        $this->confirmed($request)->forceFill(['totp_secret' => null, 'totp_confirmed_at' => null, 'totp_last_step' => null, 'recovery_codes' => null])->save();

        return response()->json(null, 204);
    }

    /** Changing 2FA needs the password again, so a stolen access token is not enough. */
    private function confirmed(Request $request): User
    {
        $data = $request->validate(['password' => ['required', 'string', 'max:200']]);
        $user = User::findOrFail($request->attributes->get('actor')->userId);
        abort_unless(Hash::check($data['password'], $user->password), 422, 'The password is wrong.');

        return $user;
    }
}
