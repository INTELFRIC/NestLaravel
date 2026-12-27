# notifications-service

Email, SMS and in-app notifications. Base URL in development: `http://localhost:8103/api`.

Your backend, with `X-Api-Key`:

```
POST /notifications/send
{ "channels": ["email", "in_app"], "user_id": "…", "email": "a@b.com",
  "template": "welcome", "data": { "name": "Ada" }, "idempotency_key": "signup-42" }
GET /notifications/{id}
```

Use `template` (see `config/notifications.php`) or `subject` + `body`. `sms` needs `phone` in E.164 form.
`force: true` sends even when the user turned that channel off.

The signed-in user, with their access token:

```
GET  /me/notifications            POST /me/notifications/{id}/read     POST /me/notifications/read-all
GET  /me/preferences              PUT  /me/preferences   {"email": false}
```

Email and SMS are sent by the `notifications-worker` container and retried twice.
