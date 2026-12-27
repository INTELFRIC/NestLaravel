# media-service

File uploads and delivery. Base URL in development: `http://localhost:8102/api`.
Authenticate with a user's access token, or from your backend with `X-Api-Key`.

| Method and path | Notes |
|---|---|
| `POST /media` | multipart `file`, `visibility` = `private` (default) or `public`; `owner_id` (backend only, required) |
| `GET /media` | your files; the backend may pass `?owner_id=` |
| `GET /media/{id}`, `DELETE /media/{id}` | owner, `admin` role or backend |
| `GET /media/{id}/download`, `/thumbnail` | same |
| `POST /media/{id}/signed-url` | a 10-minute link that needs no header |
| `GET /public/{id}` | public files only |

Accepted types are listed in `config/media.php` and are detected from the file content. HTML and SVG are
refused on purpose. There is no virus scanning.
