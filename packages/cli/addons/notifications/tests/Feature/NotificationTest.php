<?php

namespace Tests\Feature;

use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

class NotificationTest extends TestCase
{
    use RefreshDatabase;

    private function send(array $payload)
    {
        return $this->postJson('/api/notifications/send', $payload, $this->asService());
    }

    public function test_only_the_backend_can_send(): void
    {
        $this->postJson('/api/notifications/send', [], $this->asUser())->assertUnauthorized();
        config(['platform.service_key' => '']);
        $this->postJson('/api/notifications/send', [], ['X-Api-Key' => ''])->assertUnauthorized();
    }

    public function test_template_email_and_inbox(): void
    {
        $this->send(['channels' => ['email', 'in_app'], 'user_id' => 'u1', 'email' => 'ada@example.com', 'template' => 'welcome', 'data' => ['name' => 'Ada']])
            ->assertStatus(202)->assertJsonPath('data.0.status', 'sent');

        $id = $this->getJson('/api/me/notifications', $this->asUser('u1'))->assertOk()
            ->assertJsonPath('data.0.subject', 'Welcome, Ada')->assertJsonPath('meta.unread', 1)->json('data.0.id');
        $this->postJson("/api/me/notifications/{$id}/read", [], $this->asUser('u2'))->assertNotFound();
        $this->postJson("/api/me/notifications/{$id}/read", [], $this->asUser('u1'))->assertOk();
        $this->getJson('/api/me/notifications', $this->asUser('u1'))->assertJsonPath('meta.unread', 0);
    }

    public function test_idempotency_and_preferences(): void
    {
        $payload = ['channels' => ['in_app'], 'user_id' => 'u1', 'subject' => 'Hi', 'body' => 'There', 'idempotency_key' => 'order-7'];
        $first = $this->send($payload)->json('data.0.id');
        $this->assertSame($first, $this->send($payload)->json('data.0.id'));

        $this->putJson('/api/me/preferences', ['in_app' => false], $this->asUser('u1'))->assertOk()->assertJsonPath('data.in_app', false);
        unset($payload['idempotency_key']);
        $this->send($payload)->assertJsonPath('data.0.status', 'skipped');
        $this->send($payload + ['force' => true])->assertJsonPath('data.0.status', 'sent');
    }

    public function test_sms_goes_to_twilio_and_needs_a_phone(): void
    {
        config(['notifications.sms.driver' => 'twilio', 'notifications.sms.twilio' => ['sid' => 'AC1', 'token' => 't', 'from' => '+15550000000']]);
        Http::fake(['api.twilio.com/*' => Http::response([], 201)]);

        $this->send(['channels' => ['sms'], 'subject' => 's', 'body' => 'b'])->assertStatus(422);
        $this->send(['channels' => ['sms'], 'phone' => '+255700000000', 'subject' => 's', 'body' => 'b'])->assertJsonPath('data.0.status', 'sent');
        Http::assertSentCount(1);
    }
}
