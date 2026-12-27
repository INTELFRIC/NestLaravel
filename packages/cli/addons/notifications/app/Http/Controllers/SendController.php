<?php

namespace App\Http\Controllers;

use App\Jobs\DeliverNotification;
use App\Models\Notification;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\Rule;

/** Called by your backend with the service key. */
class SendController
{
    public function send(Request $request): JsonResponse
    {
        $wants = fn (string $channel) => Rule::requiredIf(in_array($channel, (array) $request->input('channels'), true));
        $data = $request->validate([
            'channels' => ['required', 'array', 'min:1'],
            'channels.*' => ['distinct', 'in:'.implode(',', config('notifications.channels'))],
            'user_id' => [$wants('in_app'), 'nullable', 'string', 'max:64'],
            'email' => [$wants('email'), 'nullable', 'email'],
            'phone' => [$wants('sms'), 'nullable', 'regex:/^\+[1-9]\d{6,14}$/'],
            'template' => ['nullable', 'string', 'required_without:body'],
            'subject' => ['nullable', 'string', 'max:200', 'required_without:template'],
            'body' => ['nullable', 'string', 'max:10000', 'required_without:template'],
            'data' => ['nullable', 'array'],
            // Send even when the user turned the channel off (security alerts, receipts).
            'force' => ['nullable', 'boolean'],
            'idempotency_key' => ['nullable', 'string', 'max:100'],
        ]);
        [$subject, $body] = $this->content($data);

        $results = [];
        foreach ($data['channels'] as $channel) {
            $results[] = $this->queue($channel, $data, $subject, $body);
        }

        return response()->json(['data' => $results], 202);
    }

    public function show(string $id): JsonResponse
    {
        $note = Notification::findOrFail($id);

        return response()->json(['data' => $note->summary() + ['error' => $note->error]]);
    }

    private function content(array $data): array
    {
        if (empty($data['template'])) {
            return [$data['subject'], $data['body']];
        }
        $template = config('notifications.templates')[$data['template']] ?? null;
        abort_if($template === null, 422, "Unknown template \"{$data['template']}\".");
        $replace = [];
        foreach ($data['data'] ?? [] as $key => $value) {
            abort_unless(is_scalar($value), 422, "data.{$key} must be text or a number.");
            $replace["{{{$key}}}"] = (string) $value;
        }

        return [strtr($template['subject'], $replace), strtr($template['body'], $replace)];
    }

    private function queue(string $channel, array $data, string $subject, string $body): array
    {
        // Retrying a request with the same key returns the first result instead of sending twice.
        $key = isset($data['idempotency_key']) ? "{$data['idempotency_key']}:{$channel}" : null;
        if ($key && ($existing = Notification::where('idempotency_key', $key)->first())) {
            return ['channel' => $channel, 'id' => $existing->id, 'status' => $existing->status];
        }
        $userId = $data['user_id'] ?? null;
        $disabled = $userId && empty($data['force'])
            && DB::table('preferences')->where(['user_id' => $userId, 'channel' => $channel, 'enabled' => false])->exists();
        if ($disabled) {
            return ['channel' => $channel, 'id' => null, 'status' => 'skipped'];
        }

        try {
            $note = Notification::create([
                'user_id' => $userId,
                'channel' => $channel,
                'recipient' => match ($channel) { 'email' => $data['email'], 'sms' => $data['phone'], default => null },
                'subject' => $subject,
                'body' => $body,
                'status' => $channel === 'in_app' ? 'sent' : 'queued',
                'sent_at' => $channel === 'in_app' ? now() : null,
                'idempotency_key' => $key,
            ]);
        } catch (UniqueConstraintViolationException) {
            $note = Notification::where('idempotency_key', $key)->firstOrFail();

            return ['channel' => $channel, 'id' => $note->id, 'status' => $note->status];
        }
        if ($channel !== 'in_app') {
            DeliverNotification::dispatch($note->id);
        }

        return ['channel' => $channel, 'id' => $note->id, 'status' => $note->refresh()->status];
    }
}
