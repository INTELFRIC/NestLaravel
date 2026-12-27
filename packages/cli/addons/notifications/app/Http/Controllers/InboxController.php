<?php

namespace App\Http\Controllers;

use App\Models\Notification;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;

/** The signed-in user's in-app inbox and channel preferences. */
class InboxController
{
    public function index(Request $request): JsonResponse
    {
        $page = $this->inbox($request)->latest()->paginate(25);

        return response()->json([
            'data' => collect($page->items())->map->summary(),
            'meta' => ['unread' => $this->inbox($request)->whereNull('read_at')->count(), 'page' => $page->currentPage(), 'last_page' => $page->lastPage()],
        ]);
    }

    public function read(Request $request, string $id): JsonResponse
    {
        $note = $this->inbox($request)->whereKey($id)->firstOrFail();
        $note->update(['read_at' => $note->read_at ?? now()]);

        return response()->json(['data' => $note->summary()]);
    }

    public function readAll(Request $request): JsonResponse
    {
        $this->inbox($request)->whereNull('read_at')->update(['read_at' => now()]);

        return response()->json(null, 204);
    }

    public function preferences(Request $request): JsonResponse
    {
        $saved = DB::table('preferences')->where('user_id', $this->userId($request))->pluck('enabled', 'channel');

        return response()->json(['data' => collect(config('notifications.channels'))->mapWithKeys(fn ($c) => [$c => (bool) ($saved[$c] ?? true)])]);
    }

    public function updatePreferences(Request $request): JsonResponse
    {
        $rules = collect(config('notifications.channels'))->mapWithKeys(fn ($c) => [$c => ['sometimes', 'boolean']])->all();
        foreach ($request->validate($rules) as $channel => $enabled) {
            DB::table('preferences')->updateOrInsert(['user_id' => $this->userId($request), 'channel' => $channel], ['enabled' => (bool) $enabled]);
        }

        return $this->preferences($request);
    }

    private function userId(Request $request): string
    {
        return $request->attributes->get('actor')->userId;
    }

    private function inbox(Request $request)
    {
        return Notification::where('user_id', $this->userId($request))->where('channel', 'in_app');
    }
}
