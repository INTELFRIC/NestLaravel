<?php

namespace App\Infrastructure\Platform;

use Illuminate\Http\Client\PendingRequest;
use Illuminate\Support\Facades\Http;

/** Calls to the platform services (auth, media, notifications). */
final class Platform
{
    /** The signed-in user behind an access token, or null when it is invalid or signed out. */
    public function user(?string $accessToken): ?array
    {
        if (blank($accessToken)) {
            return null;
        }
        $response = $this->request('auth')->withToken($accessToken)->get('auth/me');
        if (in_array($response->status(), [401, 404], true)) {
            return null;
        }

        return $response->throw()->json('data');
    }

    /** @param array{channels: string[], user_id?: string, email?: string, phone?: string, template?: string, subject?: string, body?: string, data?: array, idempotency_key?: string} $message */
    public function notify(array $message): array
    {
        return $this->request('notifications')->post('notifications/send', $message)->throw()->json('data');
    }

    /** Store a file for a user. */
    public function upload(string $ownerId, string $path, string $visibility = 'private'): array
    {
        return $this->request('media')->attach('file', fopen($path, 'r'), basename($path))
            ->post('media', ['owner_id' => $ownerId, 'visibility' => $visibility])->throw()->json('data');
    }

    /** A temporary link to a private file. */
    public function signedUrl(string $mediaId): string
    {
        return $this->request('media')->post("media/{$mediaId}/signed-url")->throw()->json('data.url');
    }

    private function request(string $service): PendingRequest
    {
        $config = config("platform_services.{$service}");

        return Http::baseUrl(rtrim((string) $config['url'], '/').'/api')->acceptJson()->timeout(10)
            ->withHeaders(array_filter(['X-Api-Key' => $config['key'] ?? null]));
    }
}
