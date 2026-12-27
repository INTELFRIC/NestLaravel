<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('notifications', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->string('user_id', 64)->nullable()->index();
            $table->string('channel', 10);
            $table->string('recipient')->nullable();
            $table->string('subject');
            $table->text('body');
            $table->string('status', 10)->default('queued');
            $table->text('error')->nullable();
            $table->string('idempotency_key', 120)->nullable()->unique();
            $table->timestamp('sent_at')->nullable();
            $table->timestamp('read_at')->nullable();
            $table->timestamps();
        });
        Schema::create('preferences', function (Blueprint $table) {
            $table->string('user_id', 64);
            $table->string('channel', 10);
            $table->boolean('enabled');
            $table->primary(['user_id', 'channel']);
        });
        Schema::create('jobs', function (Blueprint $table) {
            $table->id();
            $table->string('queue')->index();
            $table->longText('payload');
            $table->unsignedSmallInteger('attempts');
            $table->unsignedInteger('reserved_at')->nullable();
            $table->unsignedInteger('available_at');
            $table->unsignedInteger('created_at');
        });
        Schema::create('failed_jobs', function (Blueprint $table) {
            $table->id();
            $table->string('uuid')->unique();
            $table->text('connection');
            $table->text('queue');
            $table->longText('payload');
            $table->longText('exception');
            $table->timestamp('failed_at')->useCurrent();
        });
        Schema::create('cache', function (Blueprint $table) {
            $table->string('key')->primary();
            $table->mediumText('value');
            $table->bigInteger('expiration')->index();
        });
    }

    public function down(): void
    {
        foreach (['cache', 'failed_jobs', 'jobs', 'preferences', 'notifications'] as $table) {
            Schema::dropIfExists($table);
        }
    }
};
