<?php

namespace Tests\Feature\Console;

use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Tests\TestCase;

/** `nestlaravel production:check` runs `nestlaravel:check` in every app, the gateway included. */
class ProductionCheckTest extends TestCase
{
    use RefreshDatabase;

    public function test_the_gateway_can_be_audited_against_its_own_tables(): void
    {
        Artisan::call('nestlaravel:check', ['--json' => true]);

        $findings = collect(json_decode(trim(Artisan::output()), true)['findings'])->keyBy('id');

        $this->assertSame('pass', $findings['migrations']['status']);
        $this->assertSame('warn', $findings['consumer_reliability']['status']);
        $this->assertFalse($findings->has('inbox'), 'the gateway does not use the kit inbox');
        $this->assertFalse($findings->keys()->contains(fn (string $id) => str_starts_with($id, 'check_error')));
    }
}
