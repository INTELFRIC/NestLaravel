<?php

namespace Tests\Feature;

use App\Models\User;
use App\Support\Jwt;
use App\Support\Tokens;
use App\Support\Totp;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class AuthTest extends TestCase
{
    use RefreshDatabase;

    private const PASSWORD = 'correct horse battery';

    private function register(string $email = 'ada@example.com'): array
    {
        return $this->postJson('/api/auth/register', ['name' => 'Ada', 'email' => $email, 'password' => self::PASSWORD])
            ->assertCreated()->json('data');
    }

    private function bearer(string $token): array
    {
        return ['Authorization' => "Bearer {$token}"];
    }

    public function test_register_login_and_me(): void
    {
        $this->register('Ada@Example.com');
        $data = $this->postJson('/api/auth/login', ['email' => 'ada@example.com', 'password' => self::PASSWORD])->assertOk()->json('data');

        $this->getJson('/api/auth/me', $this->bearer($data['access_token']))->assertOk()->assertJsonPath('data.email', 'ada@example.com');
        $this->assertNotNull(Jwt::verify($data['access_token'], Jwt::pem(config('platform.public_key')), 'nestlaravel-auth'));
    }

    public function test_tampered_and_expired_tokens_are_rejected(): void
    {
        $token = $this->register()['access_token'];
        [$header, , $signature] = explode('.', $token);
        $forged = $header.'.'.Jwt::encode(json_encode(['sub' => 'x', 'iss' => 'nestlaravel-auth', 'aud' => Jwt::AUDIENCE, 'exp' => time() + 60])).'.'.$signature;

        $this->getJson('/api/auth/me', $this->bearer($forged))->assertUnauthorized();
        $this->travel(16)->minutes();
        $this->getJson('/api/auth/me', $this->bearer($token))->assertUnauthorized();
    }

    public function test_wrong_password_is_throttled(): void
    {
        $this->register();
        foreach (range(1, 5) as $_) {
            $this->postJson('/api/auth/login', ['email' => 'ada@example.com', 'password' => 'wrong'])->assertUnauthorized();
        }
        $this->postJson('/api/auth/login', ['email' => 'ada@example.com', 'password' => self::PASSWORD])->assertStatus(429);
    }

    public function test_refresh_rotates_and_reuse_ends_the_session(): void
    {
        $first = $this->register()['refresh_token'];
        $second = $this->postJson('/api/auth/refresh', ['refresh_token' => $first])->assertOk()->json('data');

        $this->postJson('/api/auth/refresh', ['refresh_token' => $first])->assertUnauthorized();
        $this->postJson('/api/auth/refresh', ['refresh_token' => $second['refresh_token']])->assertUnauthorized();
        $this->getJson('/api/auth/me', $this->bearer($second['access_token']))->assertUnauthorized();
    }

    public function test_logout_ends_the_session(): void
    {
        $data = $this->register();
        $this->postJson('/api/auth/logout', [], $this->bearer($data['access_token']))->assertNoContent();
        $this->getJson('/api/auth/me', $this->bearer($data['access_token']))->assertUnauthorized();
        $this->postJson('/api/auth/refresh', ['refresh_token' => $data['refresh_token']])->assertUnauthorized();
    }

    public function test_password_reset_link_works_once_and_signs_out(): void
    {
        $data = $this->register();
        $token = Tokens::oneTime(User::first(), 'reset', 60);
        $body = ['token' => $token, 'password' => 'another long password'];

        $this->postJson('/api/auth/reset-password', $body)->assertOk();
        $this->postJson('/api/auth/reset-password', $body)->assertStatus(422);
        $this->postJson('/api/auth/refresh', ['refresh_token' => $data['refresh_token']])->assertUnauthorized();
        $this->postJson('/api/auth/login', ['email' => 'ada@example.com', 'password' => 'another long password'])->assertOk();
    }

    public function test_forgot_password_answers_the_same_for_unknown_accounts(): void
    {
        $this->register();
        $known = $this->postJson('/api/auth/forgot-password', ['email' => 'ada@example.com'])->assertOk()->json();
        $unknown = $this->postJson('/api/auth/forgot-password', ['email' => 'nobody@example.com'])->assertOk()->json();
        $this->assertSame($known, $unknown);
    }

    public function test_two_factor_needs_a_fresh_code_or_recovery_code(): void
    {
        $access = $this->register()['access_token'];
        $secret = $this->postJson('/api/auth/2fa/setup', ['password' => self::PASSWORD], $this->bearer($access))->assertOk()->json('data.secret');
        $step = intdiv(time(), 30);
        $codes = $this->postJson('/api/auth/2fa/confirm', ['otp' => Totp::code($secret, $step)], $this->bearer($access))
            ->assertOk()->json('data.recovery_codes');
        $login = ['email' => 'ada@example.com', 'password' => self::PASSWORD];

        $this->postJson('/api/auth/login', $login)->assertUnauthorized()->assertJsonPath('two_factor_required', true);
        // The confirming code cannot be replayed.
        $this->postJson('/api/auth/login', $login + ['otp' => Totp::code($secret, $step)])->assertUnauthorized();
        $this->postJson('/api/auth/login', $login + ['otp' => Totp::code($secret, $step + 1)])->assertOk();
        $this->postJson('/api/auth/login', $login + ['recovery_code' => $codes[0]])->assertOk();
        $this->postJson('/api/auth/login', $login + ['recovery_code' => $codes[0]])->assertUnauthorized();
    }

    public function test_totp_matches_the_rfc_6238_vector(): void
    {
        // Secret "12345678901234567890", time 59 s.
        $this->assertSame('287082', Totp::code('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1));
    }

    public function test_jwks_publishes_the_public_key(): void
    {
        $this->getJson('/api/.well-known/jwks.json')->assertOk()->assertJsonPath('keys.0.alg', 'RS256');
    }
}
