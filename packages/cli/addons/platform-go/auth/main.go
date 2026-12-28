// auth-service: accounts, tokens, email verification, password reset and two-factor sign-in.
//
//	service serve [--port=80]
//	service migrate
//	service role <email> <role> [--remove]
package main

import (
	"embed"

	"service/internal/auth"
	"service/internal/kit"
)

//go:embed migrations/*.sql
var migrations embed.FS

func main() { kit.Run(auth.App(migrations)) }
