//! What a file is, judged by its content, and JPEG previews of images.

use std::io::Cursor;

use image::{ImageDecoder, ImageReader, Rgb, RgbImage};

pub const THUMBNAIL_SIZE: u32 = 320;

/// Types are detected from the file content, never from the name. HTML and SVG are left out: they can run scripts.
pub fn extension(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "application/pdf" => "pdf",
        "text/plain" => "txt",
        "text/csv" => "csv",
        "audio/mpeg" => "mp3",
        "video/mp4" => "mp4",
        "application/zip" => "zip",
        _ => return None,
    })
}

pub fn detect(bytes: &[u8], name: &str) -> &'static str {
    let starts = |prefix: &[u8]| bytes.starts_with(prefix);
    let at = |offset: usize, part: &[u8]| bytes.get(offset..offset + part.len()) == Some(part);
    if starts(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if starts(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if starts(b"GIF87a") || starts(b"GIF89a") {
        "image/gif"
    } else if starts(b"RIFF") && at(8, b"WEBP") {
        "image/webp"
    } else if starts(b"%PDF-") {
        "application/pdf"
    } else if at(4, b"ftyp") {
        "video/mp4"
    } else if starts(b"PK\x03\x04") || starts(b"PK\x05\x06") {
        "application/zip"
    } else if starts(b"ID3") || starts(b"\xff\xfb") || starts(b"\xff\xf3") || starts(b"\xff\xf2") {
        "audio/mpeg"
    } else {
        text(&bytes[..bytes.len().min(512)], name)
    }
}

fn text(head: &[u8], name: &str) -> &'static str {
    if head.iter().any(|&b| matches!(b, 0..=8 | 11 | 14..=26 | 28..=31)) {
        return "application/octet-stream";
    }
    let start = String::from_utf8_lossy(head).trim_start().to_ascii_lowercase();
    let markup = ["<!doctype html", "<html", "<head", "<script", "<iframe", "<body", "<table", "<a ", "<div", "<style", "<!--", "<h1", "<p", "<br", "<b", "<?xml", "<svg"];
    if markup.iter().any(|tag| start.starts_with(tag)) {
        "text/html"
    } else if name.to_ascii_lowercase().ends_with(".csv") {
        "text/csv"
    } else {
        "text/plain"
    }
}

/// A JPEG preview, or `None` when the image cannot or should not be decoded.
pub fn thumbnail(bytes: &[u8]) -> Option<Vec<u8>> {
    let reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    // A tiny file can declare a huge canvas; refuse before decoding allocates it.
    if u64::from(width) * u64::from(height) > 40_000_000 || width == 0 || height == 0 {
        return None;
    }
    let source = image::DynamicImage::from_decoder(decoder).ok()?;
    let small = if width.max(height) > THUMBNAIL_SIZE { source.thumbnail(THUMBNAIL_SIZE, THUMBNAIL_SIZE) } else { source };
    // Transparent areas become white: JPEG has no alpha.
    let rgba = small.to_rgba8();
    let flat = RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [r, g, b, a] = rgba.get_pixel(x, y).0;
        let mix = |c: u8| ((u16::from(c) * u16::from(a) + 255 * (255 - u16::from(a))) / 255) as u8;
        Rgb([mix(r), mix(g), mix(b)])
    });
    let mut out = Cursor::new(Vec::new());
    flat.write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82)).ok()?;
    Some(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_type_comes_from_the_content() {
        assert!(extension(detect(b"<html><script>alert(1)</script></html>", "cat.png")).is_none());
        let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
        assert_eq!(detect(png, "dot.txt"), "image/png");
        assert_eq!(detect(b"a,b\n1,2\n", "x.csv"), "text/csv");
    }
}
