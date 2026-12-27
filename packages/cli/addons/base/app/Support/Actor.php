<?php

namespace App\Support;

/** Who is calling: a signed-in user (from the access token) or your backend (service key). */
final class Actor
{
    public function __construct(
        public readonly ?string $userId,
        public readonly array $roles = [],
        public readonly bool $isService = false,
        public readonly ?string $sessionId = null,
    ) {}

    public function isAdmin(): bool
    {
        return in_array('admin', $this->roles, true);
    }

    public function owns(?string $ownerId): bool
    {
        return $this->isService || $this->isAdmin() || ($this->userId !== null && $this->userId === $ownerId);
    }
}
