<?php

namespace Tests\Feature\Console;

use App\Infrastructure\Kafka\Outbox\OutboxMessage;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Str;
use Tests\TestCase;

/** `nestlaravel outbox:status` and friends run in every app, so the gateway must have them too. */
class KafkaOperationsCommandsTest extends TestCase
{
    use RefreshDatabase;

    public function test_the_read_only_commands_run_on_the_gateway(): void
    {
        foreach (['kafka:health', 'events:list', 'events:check', 'dlq:list'] as $command) {
            $this->assertSame(0, Artisan::call($command), "{$command}: ".Artisan::output());
        }
    }

    public function test_outbox_status_lists_and_requeues_failed_rows_in_the_gateway_table(): void
    {
        $row = OutboxMessage::query()->create([
            'event_id' => (string) Str::uuid(), 'event_type' => 'orders.created', 'aggregate_id' => '1',
            'aggregate_type' => 'orders', 'payload' => [], 'topic' => 'orders.events', 'status' => 'failed', 'attempts' => 5,
        ]);

        $this->assertSame(0, Artisan::call('outbox:status', ['--json' => true, '--failed' => true]));
        $report = json_decode(trim(Artisan::output()), true);
        $this->assertSame(1, $report['status']['failed']);
        $this->assertSame($row->event_id, $report['failed'][0]['event_id']);

        $this->artisan('outbox:status --failed')->assertExitCode(0);
        $this->artisan('outbox:status --requeue')->assertExitCode(0);

        $this->assertSame(['pending', 0], [$row->fresh()->status, $row->fresh()->attempts]);
    }
}
