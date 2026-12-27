<?php

namespace App\Http\Controllers;

use App\Models\Media;
use App\Support\Thumbnail;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Facades\URL;
use Illuminate\Support\Str;
use Symfony\Component\HttpFoundation\StreamedResponse;

class MediaController
{
    public function store(Request $request): JsonResponse
    {
        $actor = $request->attributes->get('actor');
        $data = $request->validate([
            'file' => ['required', 'file', 'max:'.config('media.max_kb')],
            'visibility' => ['nullable', 'in:private,public'],
            // Only your backend may upload on someone's behalf.
            'owner_id' => [$actor->isService ? 'required' : 'prohibited', 'string', 'max:64'],
        ]);
        $file = $request->file('file');
        $mime = (string) $file->getMimeType();
        $extension = config('media.types')[$mime] ?? null;
        abort_if($extension === null, 422, "Files of type {$mime} are not accepted.");

        $disk = config('media.disk');
        $owner = $actor->isService ? $data['owner_id'] : $actor->userId;
        $key = date('Y/m').'/'.Str::uuid();
        $path = "{$key}.{$extension}";
        abort_unless(Storage::disk($disk)->putFileAs(dirname($path), $file, basename($path)), 500, 'The file could not be stored.');

        $thumbnailPath = null;
        if (str_starts_with($mime, 'image/') && ($jpeg = Thumbnail::make($file->getRealPath(), config('media.thumbnail_size')))) {
            $thumbnailPath = "{$key}_thumb.jpg";
            Storage::disk($disk)->put($thumbnailPath, $jpeg);
        }

        $media = Media::create([
            'owner_id' => $owner,
            'disk' => $disk,
            'path' => $path,
            'thumbnail_path' => $thumbnailPath,
            'name' => Str::limit(basename($file->getClientOriginalName()), 200, ''),
            'mime' => $mime,
            'size' => $file->getSize(),
            'visibility' => $data['visibility'] ?? 'private',
        ]);

        return response()->json(['data' => $media->summary()], 201);
    }

    public function index(Request $request): JsonResponse
    {
        $actor = $request->attributes->get('actor');
        $owner = $actor->isService ? $request->query('owner_id') : $actor->userId;
        $page = Media::query()->when($owner, fn ($q) => $q->where('owner_id', $owner))->latest()->paginate(25);

        return response()->json([
            'data' => collect($page->items())->map->summary(),
            'meta' => ['page' => $page->currentPage(), 'last_page' => $page->lastPage(), 'total' => $page->total()],
        ]);
    }

    public function show(Request $request, string $id): JsonResponse
    {
        return response()->json(['data' => $this->owned($request, $id)->summary()]);
    }

    public function download(Request $request, string $id): StreamedResponse
    {
        return $this->stream($this->owned($request, $id));
    }

    public function thumbnail(Request $request, string $id): StreamedResponse
    {
        $media = $this->owned($request, $id);
        abort_if($media->thumbnail_path === null, 404);

        return Storage::disk($media->disk)->response($media->thumbnail_path, 'thumbnail.jpg', $this->headers('image/jpeg'));
    }

    public function public(string $id): StreamedResponse
    {
        return $this->stream($this->find($id)->where('visibility', 'public')->firstOrFail());
    }

    /** A short-lived link for <img src> and downloads, where no Authorization header can be sent. */
    public function sign(Request $request, string $id): JsonResponse
    {
        $media = $this->owned($request, $id);
        $expires = now()->addMinutes(config('media.signed_url_minutes'));
        // Signed without the host, so the link stays valid behind a reverse proxy.
        $path = URL::temporarySignedRoute('media.signed', $expires, ['id' => $media->id], absolute: false);

        return response()->json(['data' => ['url' => Media::link($path), 'expires_at' => $expires->toIso8601String()]]);
    }

    public function signed(string $id): StreamedResponse
    {
        return $this->stream($this->find($id)->firstOrFail());
    }

    public function destroy(Request $request, string $id): JsonResponse
    {
        $media = $this->owned($request, $id);
        Storage::disk($media->disk)->delete(array_filter([$media->path, $media->thumbnail_path]));
        $media->delete();

        return response()->json(null, 204);
    }

    private function find(string $id)
    {
        abort_unless(Str::isUuid($id), 404);

        return Media::whereKey($id);
    }

    /** Someone else's file answers 404, not 403: ids of other users are not confirmed. */
    private function owned(Request $request, string $id): Media
    {
        $media = $this->find($id)->firstOrFail();
        abort_unless($request->attributes->get('actor')->owns($media->owner_id), 404);

        return $media;
    }

    private function stream(Media $media): StreamedResponse
    {
        // Only images and PDFs render in the browser; everything else downloads.
        $inline = str_starts_with($media->mime, 'image/') || $media->mime === 'application/pdf';

        return Storage::disk($media->disk)->response($media->path, Str::ascii($media->name) ?: 'file', $this->headers($media->mime), $inline ? 'inline' : 'attachment');
    }

    private function headers(string $mime): array
    {
        return ['Content-Type' => $mime, 'X-Content-Type-Options' => 'nosniff', 'Content-Security-Policy' => "default-src 'none'; img-src 'self'; sandbox"];
    }
}
