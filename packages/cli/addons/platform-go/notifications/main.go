// notifications-service: email, SMS and in-app notifications.
//
//	service serve [--port=80]
//	service worker              sends queued email and SMS
//	service migrate
package main

import (
	"embed"

	"service/internal/kit"
	"service/internal/notifications"
)

//go:embed migrations/*.sql
var migrations embed.FS

func main() { kit.Run(notifications.App(migrations)) }
