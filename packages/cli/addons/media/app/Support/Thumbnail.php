<?php

namespace App\Support;

/** A JPEG preview for images, made with GD. Returns null when the image cannot or should not be decoded. */
final class Thumbnail
{
    public static function make(string $file, int $size): ?string
    {
        $info = @getimagesize($file);
        // A tiny file can declare a huge canvas; refuse before GD allocates it.
        if (! function_exists('imagecreatefromstring') || $info === false || $info[0] * $info[1] > 40_000_000) {
            return null;
        }
        $source = @imagecreatefromstring((string) file_get_contents($file));
        if ($source === false) {
            return null;
        }
        $scale = min(1, $size / max($info[0], $info[1]));
        [$width, $height] = [max(1, (int) ($info[0] * $scale)), max(1, (int) ($info[1] * $scale))];
        $target = imagecreatetruecolor($width, $height);
        imagefill($target, 0, 0, imagecolorallocate($target, 255, 255, 255));
        imagecopyresampled($target, $source, 0, 0, 0, 0, $width, $height, $info[0], $info[1]);
        ob_start();
        imagejpeg($target, null, 82);

        return (string) ob_get_clean();
    }
}
