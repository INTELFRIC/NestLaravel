<?php

namespace App\Support;

/** RS256 only. The algorithm is never taken from the token, so "none" and HMAC confusion cannot apply. */
final class Jwt
{
    public const AUDIENCE = 'nestlaravel';

    public static function sign(array $claims, string $privatePem): string
    {
        $data = self::encode(json_encode(['alg' => 'RS256', 'typ' => 'JWT'])).'.'.self::encode(json_encode($claims));
        if (! openssl_sign($data, $signature, $privatePem, OPENSSL_ALGO_SHA256)) {
            throw new \RuntimeException('Could not sign the token: check AUTH_PRIVATE_KEY.');
        }

        return $data.'.'.self::encode($signature);
    }

    /** The claims of a valid, unexpired token from our issuer; null otherwise. */
    public static function verify(string $token, string $publicPem, string $issuer): ?array
    {
        $parts = explode('.', $token);
        if (count($parts) !== 3 || $publicPem === '') {
            return null;
        }
        if (openssl_verify($parts[0].'.'.$parts[1], self::decode($parts[2]), $publicPem, OPENSSL_ALGO_SHA256) !== 1) {
            return null;
        }
        $claims = json_decode(self::decode($parts[1]), true);
        $valid = is_array($claims)
            && ($claims['iss'] ?? null) === $issuer
            && ($claims['aud'] ?? null) === self::AUDIENCE
            && ($claims['exp'] ?? 0) > now()->getTimestamp()
            && isset($claims['sub']);

        return $valid ? $claims : null;
    }

    public static function encode(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    private static function decode(string $value): string
    {
        return (string) base64_decode(strtr($value, '-_', '+/'));
    }

    /** Keys travel through .env files as base64 so that a PEM stays on one line. */
    public static function pem(?string $base64): string
    {
        return (string) base64_decode((string) $base64);
    }
}
