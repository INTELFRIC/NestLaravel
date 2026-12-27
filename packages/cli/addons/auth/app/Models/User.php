<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;

class User extends Model
{
    use HasUuids;

    protected $fillable = ['name', 'email', 'password'];

    protected $attributes = ['roles' => '[]'];

    protected $hidden = ['password', 'totp_secret', 'recovery_codes', 'totp_last_step'];

    protected function casts(): array
    {
        return [
            'password' => 'hashed',
            'roles' => 'array',
            'email_verified_at' => 'datetime',
            'totp_confirmed_at' => 'datetime',
            'totp_secret' => 'encrypted',
            'recovery_codes' => 'encrypted:array',
        ];
    }

    public function hasTwoFactor(): bool
    {
        return $this->totp_confirmed_at !== null;
    }

    public function profile(): array
    {
        return [
            'id' => $this->id,
            'name' => $this->name,
            'email' => $this->email,
            'roles' => $this->roles,
            'email_verified' => $this->email_verified_at !== null,
            'two_factor' => $this->hasTwoFactor(),
        ];
    }
}
