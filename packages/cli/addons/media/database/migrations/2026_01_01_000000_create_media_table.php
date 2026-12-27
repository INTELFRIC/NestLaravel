<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('media', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('owner_id', 64)->index();
            $table->string('disk', 20);
            $table->string('path');
            $table->string('thumbnail_path')->nullable();
            $table->string('name');
            $table->string('mime', 100);
            $table->unsignedBigInteger('size');
            $table->string('visibility', 10);
            $table->timestamps();
        });
        Schema::create('cache', function (Blueprint $table) {
            $table->string('key')->primary();
            $table->mediumText('value');
            $table->bigInteger('expiration')->index();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('cache');
        Schema::dropIfExists('media');
    }
};
