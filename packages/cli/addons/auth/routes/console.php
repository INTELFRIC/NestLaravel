<?php

use App\Models\User;
use Illuminate\Support\Facades\Artisan;

Artisan::command('auth:role {email} {role} {--remove}', function (string $email, string $role) {
    $user = User::where('email', strtolower($email))->first();
    if ($user === null) {
        $this->error("No user with email {$email}.");

        return 1;
    }
    $roles = $this->option('remove') ? array_diff($user->roles, [$role]) : array_merge($user->roles, [$role]);
    $user->forceFill(['roles' => array_values(array_unique($roles))])->save();
    $this->info("{$email}: ".(implode(', ', $user->roles) ?: 'no roles').' (applies from the next token)');
})->purpose('Grant or remove a role, e.g. auth:role you@example.com admin');
