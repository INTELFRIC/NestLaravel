package media

import (
	"bytes"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"path"
	"strings"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

// detect names the type from the first bytes of the file.
func detect(head []byte, name string) string {
	mime, _, _ := strings.Cut(http.DetectContentType(head), ";")
	// MP3 frames without an ID3 tag.
	if mime == "application/octet-stream" && len(head) > 2 && head[0] == 0xff && (head[1] == 0xfb || head[1] == 0xf3 || head[1] == 0xf2) {
		return "audio/mpeg"
	}
	if mime == "text/plain" && strings.EqualFold(path.Ext(name), ".csv") {
		return "text/csv"
	}
	return mime
}

// thumbnail is a JPEG preview, or nil when the image cannot or should not be decoded.
func thumbnail(file io.ReadSeeker) []byte {
	config, _, err := image.DecodeConfig(file)
	// A tiny file can declare a huge canvas; refuse before decoding allocates it.
	if err != nil || config.Width*config.Height > 40_000_000 || config.Width*config.Height == 0 {
		return nil
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil
	}
	source, _, err := image.Decode(file)
	if err != nil {
		return nil
	}
	scale := min(1, float64(thumbnailSize)/float64(max(config.Width, config.Height)))
	target := image.NewRGBA(image.Rect(0, 0, max(1, int(float64(config.Width)*scale)), max(1, int(float64(config.Height)*scale))))
	draw.Draw(target, target.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.CatmullRom.Scale(target, target.Bounds(), source, source.Bounds(), draw.Over, nil)
	var out bytes.Buffer
	if jpeg.Encode(&out, target, &jpeg.Options{Quality: 82}) != nil {
		return nil
	}
	return out.Bytes()
}
