<?php

use App\Http\Controllers\InboxController;
use App\Http\Controllers\SendController;
use Illuminate\Support\Facades\Route;

Route::middleware('service.key')->group(function () {
    Route::post('notifications/send', [SendController::class, 'send']);
    Route::get('notifications/{id}', [SendController::class, 'show'])->whereUuid('id');
});

Route::middleware(['token', 'throttle:120,1'])->prefix('me')->group(function () {
    Route::get('notifications', [InboxController::class, 'index']);
    Route::post('notifications/read-all', [InboxController::class, 'readAll']);
    Route::post('notifications/{id}/read', [InboxController::class, 'read'])->whereUuid('id');
    Route::get('preferences', [InboxController::class, 'preferences']);
    Route::put('preferences', [InboxController::class, 'updatePreferences']);
});
