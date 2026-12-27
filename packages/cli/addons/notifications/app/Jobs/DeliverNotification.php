<?php

namespace App\Jobs;

use App\Models\Notification;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Mail;
use Throwable;

/** Email and SMS. In-app notifications are complete as soon as they are stored. */
class DeliverNotification implements ShouldQueue
{
    use Queueable;

    public int $tries = 3;

    public array $backoff = [30, 300];

    public function __construct(public readonly string $id) {}

    public function handle(): void
    {
        $note = Notification::find($this->id);
        if ($note === null || $note->status === 'sent') {
            return;
        }
        if ($note->channel === 'email') {
            Mail::raw($note->body, fn ($m) => $m->to($note->recipient)->subject($note->subject));
        } else {
            $this->sms($note);
        }
        $note->update(['status' => 'sent', 'sent_at' => now(), 'error' => null]);
    }

    public function failed(Throwable $e): void
    {
        Notification::whereKey($this->id)->update(['status' => 'failed', 'error' => mb_substr($e->getMessage(), 0, 500)]);
    }

    private function sms(Notification $note): void
    {
        $config = config('notifications.sms');
        if ($config['driver'] === 'log') {
            // The number and text are personal data: only the id is logged.
            Log::info('SMS not sent (SMS_DRIVER=log)', ['notification' => $note->id]);

            return;
        }
        $twilio = $config['twilio'];
        Http::asForm()->withBasicAuth((string) $twilio['sid'], (string) $twilio['token'])->timeout(10)
            ->post("https://api.twilio.com/2010-04-01/Accounts/{$twilio['sid']}/Messages.json", [
                'To' => $note->recipient, 'From' => $twilio['from'], 'Body' => $note->body,
            ])->throw();
    }
}
