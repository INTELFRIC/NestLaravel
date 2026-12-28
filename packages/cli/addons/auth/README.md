# auth-service

Accounts and sign-in for your app. Base URL in development: `http://localhost:8101/api`.

| Method and path | Body | Needs |
|---|---|---|
| `POST /auth/register` | `name`, `email`, `password` (10+) | |
| `POST /auth/login` | `email`, `password`, then `otp` or `recovery_code` if 2FA is on | |
| `POST /auth/refresh` | `refresh_token` | |
| `POST /auth/forgot-password` | `email` | |
| `POST /auth/reset-password` | `token`, `password` | |
| `POST /auth/verify-email` | `token` | |
| `GET /auth/me` | | access token |
| `PUT /auth/me` | `name`, `email`, and `password` when the email changes | access token |
| `DELETE /auth/me` | `password` | access token |
| `POST /auth/logout` | | access token |
| `POST /auth/email/resend` | | access token |
| `POST /auth/change-password` | `current_password`, `password` | access token |
| `GET /auth/sessions`, `DELETE /auth/sessions/{id}` | | access token |
| `POST /auth/2fa/setup`, `POST /auth/2fa/disable` | `password` | access token |
| `POST /auth/2fa/confirm` | `otp` | access token |
| `GET /.well-known/jwks.json` | | |

Send the access token as `Authorization: Bearer <token>`. It is an RS256 JWT valid for 15 minutes.
Each refresh token works once; using one again signs that session out.

`GET /auth/me` rejects signed-out sessions immediately. Services that only verify the JWT signature
(media, notifications) accept it until it expires.

Grant a role: `docker compose -f docker-compose.services.yml exec auth php artisan auth:role you@example.com admin`
