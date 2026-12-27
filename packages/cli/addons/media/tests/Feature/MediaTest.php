<?php

namespace Tests\Feature;

use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\Storage;
use Tests\TestCase;

class MediaTest extends TestCase
{
    use RefreshDatabase;

    /** A real 1x1 PNG: the service inspects content, and fake() images would need GD. */
    private const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    protected function setUp(): void
    {
        parent::setUp();
        Storage::fake('local');
    }

    private function upload(array $headers, array $extra = [], ?string $content = null, string $name = 'dot.png')
    {
        // A real UploadedFile: fake() ones report the MIME type of their name, not of their content.
        $path = tempnam(sys_get_temp_dir(), 'media');
        file_put_contents($path, $content ?? base64_decode(self::PNG));
        $file = new UploadedFile($path, $name, null, null, true);

        return $this->post('/api/media', ['file' => $file] + $extra, $headers);
    }

    public function test_upload_list_download_and_delete(): void
    {
        $id = $this->upload($this->asUser())->assertCreated()->assertJsonPath('data.mime', 'image/png')->json('data.id');

        $this->getJson('/api/media', $this->asUser())->assertOk()->assertJsonPath('meta.total', 1);
        $this->get("/api/media/{$id}/download", $this->asUser())->assertOk()->assertHeader('X-Content-Type-Options', 'nosniff');
        $this->delete("/api/media/{$id}", [], $this->asUser())->assertNoContent();
        $this->assertSame([], Storage::disk('local')->allFiles());
    }

    public function test_other_users_cannot_see_a_private_file(): void
    {
        $id = $this->upload($this->asUser('owner'))->json('data.id');

        $this->getJson("/api/media/{$id}", $this->asUser('intruder'))->assertNotFound();
        $this->delete("/api/media/{$id}", [], $this->asUser('intruder'))->assertNotFound();
        $this->getJson("/api/public/{$id}")->assertNotFound();
        $this->getJson("/api/media/{$id}")->assertUnauthorized();
        $this->getJson("/api/media/{$id}", $this->asUser('boss', ['admin']))->assertOk();
    }

    public function test_type_is_decided_by_content(): void
    {
        $this->upload($this->asUser(), content: '<html><script>alert(1)</script></html>', name: 'cat.png')->assertStatus(422);
    }

    public function test_public_files_and_signed_links_need_no_token(): void
    {
        $public = $this->upload($this->asUser(), ['visibility' => 'public'])->json('data.id');
        $this->get("/api/public/{$public}")->assertOk();

        config(['app.url' => 'http://localhost:8102']);
        $private = $this->upload($this->asUser())->json('data.id');
        $url = $this->postJson("/api/media/{$private}/signed-url", [], $this->asUser())->assertOk()->json('data.url');
        $this->assertStringStartsWith('http://localhost:8102/api/signed/', $url);
        $this->get($url)->assertOk();
        $this->getJson($url.'x')->assertForbidden();
        $this->travel(11)->minutes();
        $this->getJson($url)->assertForbidden();
    }

    public function test_only_the_backend_can_upload_for_a_user(): void
    {
        $this->upload($this->asUser(), ['owner_id' => 'someone'])->assertJsonValidationErrors('owner_id');
        $this->upload($this->asService(), ['owner_id' => 'someone'])->assertCreated()->assertJsonPath('data.owner_id', 'someone');
    }
}
