<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;

class Media extends Model
{
    use HasUuids;

    protected $table = 'media';

    protected $guarded = [];

    /** Public links come from APP_URL, never from the request's Host header. */
    public static function link(string $path): string
    {
        return rtrim((string) config('app.url'), '/').$path;
    }

    public function summary(): array
    {
        return [
            'id' => $this->id,
            'owner_id' => $this->owner_id,
            'name' => $this->name,
            'mime' => $this->mime,
            'size' => $this->size,
            'visibility' => $this->visibility,
            'has_thumbnail' => $this->thumbnail_path !== null,
            'public_url' => $this->visibility === 'public' ? self::link("/api/public/{$this->id}") : null,
            'created_at' => $this->created_at?->toIso8601String(),
        ];
    }
}
