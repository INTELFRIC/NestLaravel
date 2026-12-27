<?php

namespace Tests;

use App\Support\Jwt;
use Illuminate\Foundation\Testing\TestCase as BaseTestCase;

abstract class TestCase extends BaseTestCase
{
    /** A throwaway RSA pair, generated once per test run. */
    private static ?array $keys = null;

    protected function setUp(): void
    {
        parent::setUp();
        if (self::$keys === null) {
            $options = ['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA];
            // Windows builds of PHP often cannot find openssl.cnf by themselves.
            foreach ([getenv('OPENSSL_CONF'), dirname(PHP_BINARY).'/extras/ssl/openssl.cnf'] as $config) {
                if ($config && is_file($config)) {
                    $options['config'] = $config;
                    break;
                }
            }
            $key = openssl_pkey_new($options);
            openssl_pkey_export($key, $private, null, $options);
            self::$keys = [$private, openssl_pkey_get_details($key)['key']];
        }
        config([
            'platform.public_key' => base64_encode(self::$keys[1]),
            'platform.private_key' => base64_encode(self::$keys[0]),
            'platform.service_key' => str_repeat('s', 40),
        ]);
    }

    /** Headers of a signed-in user. */
    protected function asUser(string $id = 'user-1', array $roles = []): array
    {
        $token = Jwt::sign([
            'iss' => config('platform.issuer'), 'aud' => Jwt::AUDIENCE, 'sub' => $id,
            'roles' => $roles, 'exp' => now()->addMinutes(5)->getTimestamp(),
        ], self::$keys[0]);

        return ['Authorization' => "Bearer {$token}", 'Accept' => 'application/json'];
    }

    protected function asService(): array
    {
        return ['X-Api-Key' => str_repeat('s', 40), 'Accept' => 'application/json'];
    }
}
