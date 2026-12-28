// media-service: file uploads, thumbnails and delivery.
//
//	service serve [--port=80]
//	service migrate
package main

import (
	"embed"

	"service/internal/kit"
	"service/internal/media"
)

//go:embed migrations/*.sql
var migrations embed.FS

func main() { kit.Run(media.App(migrations)) }
