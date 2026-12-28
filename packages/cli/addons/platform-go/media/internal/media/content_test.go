package media

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func TestTypeComesFromContent(t *testing.T) {
	if got := detect([]byte("<html><script>alert(1)</script></html>"), "cat.png"); Types[got] != "" {
		t.Fatalf("HTML accepted as %s", got)
	}
	png, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
	if got := detect(png, "dot.txt"); got != "image/png" {
		t.Fatal(got)
	}
	if thumbnail(bytes.NewReader(png)) == nil {
		t.Fatal("no thumbnail")
	}
}
