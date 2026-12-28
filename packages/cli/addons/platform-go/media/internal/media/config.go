// Package media is the service itself: change it as you like.
package media

// Types are detected from the file content, never from the name. HTML and SVG are left out: they can run scripts.
var Types = map[string]string{
	"image/jpeg":      "jpg",
	"image/png":       "png",
	"image/gif":       "gif",
	"image/webp":      "webp",
	"application/pdf": "pdf",
	"text/plain":      "txt",
	"text/csv":        "csv",
	"audio/mpeg":      "mp3",
	"video/mp4":       "mp4",
	"application/zip": "zip",
}

const (
	thumbnailSize    = 320
	signedURLMinutes = 10
)
