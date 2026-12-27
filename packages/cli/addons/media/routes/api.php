<?php

use App\Http\Controllers\MediaController;
use Illuminate\Support\Facades\Route;

Route::get('public/{id}', [MediaController::class, 'public']);
Route::get('signed/{id}', [MediaController::class, 'signed'])->middleware('signed:relative')->name('media.signed');

Route::middleware(['token.or.key', 'throttle:120,1'])->group(function () {
    Route::get('media', [MediaController::class, 'index']);
    Route::post('media', [MediaController::class, 'store']);
    Route::get('media/{id}', [MediaController::class, 'show']);
    Route::get('media/{id}/download', [MediaController::class, 'download']);
    Route::get('media/{id}/thumbnail', [MediaController::class, 'thumbnail']);
    Route::post('media/{id}/signed-url', [MediaController::class, 'sign']);
    Route::delete('media/{id}', [MediaController::class, 'destroy']);
});
