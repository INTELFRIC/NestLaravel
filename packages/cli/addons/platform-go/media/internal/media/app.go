package media

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"

	"service/internal/kit"
)

type service struct {
	c     kit.Config
	db    *sql.DB
	disks map[string]Disk
	disk  string
	maxKB int64
}

// App wires the service into the shared command line.
func App(migrations fs.FS) kit.App {
	return kit.App{Migrations: migrations, Routes: routes}
}

func routes(c kit.Config, db *sql.DB, mux *http.ServeMux) {
	all, err := disks()
	s := &service{c: c, db: db, disks: all, disk: kit.Env("MEDIA_DISK", "local"), maxKB: int64(kit.Number("MEDIA_MAX_KB", 10240))}
	if err != nil || all[s.disk] == nil {
		panic("MEDIA_DISK=" + s.disk + " is not configured: " + errors.Join(err).Error())
	}
	limit := kit.Limiter{DB: db}
	guarded := func(pattern string, h kit.Handler) {
		mux.Handle(pattern, kit.Serve(c.TokenOrKey(limit.Throttle(120, func(r *http.Request) string {
			if actor := kit.ActorFrom(r.Context()); actor.UserID != "" {
				return "user:" + actor.UserID
			}
			return "ip:" + kit.ClientIP(c, r)
		}, h))))
	}
	mux.Handle("GET /api/public/{id}", kit.Serve(s.public))
	mux.Handle("GET /api/signed/{id}", kit.Serve(s.signed))
	guarded("GET /api/media", s.index)
	guarded("POST /api/media", s.store)
	guarded("GET /api/media/{id}", s.show)
	guarded("GET /api/media/{id}/download", s.download)
	guarded("GET /api/media/{id}/thumbnail", s.thumbnail)
	guarded("POST /api/media/{id}/signed-url", s.sign)
	guarded("DELETE /api/media/{id}", s.destroy)
}

type media struct {
	ID, Owner, Disk, Path, Name, Mime, Visibility string
	Thumbnail                                     sql.NullString
	Size                                          int64
	Created                                       time.Time
}

const columns = `id, owner_id, disk, path, thumbnail_path, name, mime, size, visibility, created_at`

func scan(row interface{ Scan(...any) error }) (media, error) {
	var m media
	err := row.Scan(&m.ID, &m.Owner, &m.Disk, &m.Path, &m.Thumbnail, &m.Name, &m.Mime, &m.Size, &m.Visibility, &m.Created)
	return m, err
}

// Public links come from APP_URL, never from the request's Host header.
func (s *service) summary(m media) kit.M {
	var public any
	if m.Visibility == "public" {
		public = s.c.URL + "/api/public/" + m.ID
	}
	return kit.M{"id": m.ID, "owner_id": m.Owner, "name": m.Name, "mime": m.Mime, "size": m.Size, "visibility": m.Visibility,
		"has_thumbnail": m.Thumbnail.Valid, "public_url": public, "created_at": m.Created.UTC().Format("2006-01-02T15:04:05-07:00")}
}

func (s *service) find(ctx context.Context, id string) (media, error) {
	if !kit.IsID(id) {
		return media{}, kit.NotFound()
	}
	m, err := scan(s.db.QueryRowContext(ctx, `SELECT `+columns+` FROM media WHERE id = $1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return m, kit.NotFound()
	}
	return m, err
}

// Someone else's file answers 404, not 403: ids of other users are not confirmed.
func (s *service) owned(r *http.Request) (media, error) {
	m, err := s.find(r.Context(), r.PathValue("id"))
	if err == nil && !kit.ActorFrom(r.Context()).Owns(m.Owner) {
		err = kit.NotFound()
	}
	return m, err
}

func invalid(field, message string) error {
	return &kit.HTTPError{Status: http.StatusUnprocessableEntity, Message: message, Errors: map[string][]string{field: {message}}}
}

func (s *service) store(w http.ResponseWriter, r *http.Request) error {
	actor := kit.ActorFrom(r.Context())
	tooLarge := invalid("file", "The file field must not be greater than "+strconv.FormatInt(s.maxKB, 10)+" kilobytes.")
	r.Body = http.MaxBytesReader(w, r.Body, s.maxKB*1024+64*1024)
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			return tooLarge
		}
		return invalid("file", "The file field is required.")
	}
	defer r.MultipartForm.RemoveAll()
	file, header, err := r.FormFile("file")
	if err != nil {
		return invalid("file", "The file field is required.")
	}
	defer file.Close()
	if header.Size > s.maxKB*1024 {
		return tooLarge
	}
	visibility := r.FormValue("visibility")
	if visibility == "" {
		visibility = "private"
	}
	if visibility != "private" && visibility != "public" {
		return invalid("visibility", "The selected visibility is invalid.")
	}
	// Only your backend may upload on someone's behalf.
	owner := r.FormValue("owner_id")
	switch {
	case actor.IsService && owner == "":
		return invalid("owner_id", "The owner id field is required.")
	case !actor.IsService && owner != "":
		return invalid("owner_id", "The owner id field is prohibited.")
	case len(owner) > 64:
		return invalid("owner_id", "The owner id field must not be greater than 64 characters.")
	case !actor.IsService:
		owner = actor.UserID
	}

	name := path.Base(strings.ReplaceAll(header.Filename, `\`, "/"))
	if runes := []rune(name); len(runes) > 200 {
		name = string(runes[:200])
	}
	head := make([]byte, 512)
	n, err := io.ReadFull(file, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return err
	}
	mime := detect(head[:n], name)
	extension, ok := Types[mime]
	if !ok {
		return kit.Fail(http.StatusUnprocessableEntity, "Files of type "+mime+" are not accepted.")
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}

	id := kit.NewID()
	key := time.Now().UTC().Format("2006/01") + "/" + kit.NewID()
	m := media{ID: id, Owner: owner, Disk: s.disk, Path: key + "." + extension, Name: name, Mime: mime, Size: header.Size, Visibility: visibility}
	disk := s.disks[s.disk]
	if err := disk.Put(r.Context(), m.Path, file, header.Size, mime); err != nil {
		return err
	}
	if strings.HasPrefix(mime, "image/") {
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return err
		}
		if jpeg := thumbnail(file); jpeg != nil {
			m.Thumbnail = sql.NullString{String: key + "_thumb.jpg", Valid: true}
			if err := disk.Put(r.Context(), m.Thumbnail.String, bytes.NewReader(jpeg), int64(len(jpeg)), "image/jpeg"); err != nil {
				return err
			}
		}
	}
	err = s.db.QueryRowContext(r.Context(), `INSERT INTO media (id, owner_id, disk, path, thumbnail_path, name, mime, size, visibility)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING created_at`,
		m.ID, m.Owner, m.Disk, m.Path, m.Thumbnail, m.Name, m.Mime, m.Size, m.Visibility).Scan(&m.Created)
	if err != nil {
		return err
	}
	return kit.JSON(w, http.StatusCreated, kit.M{"data": s.summary(m)})
}

func (s *service) index(w http.ResponseWriter, r *http.Request) error {
	actor := kit.ActorFrom(r.Context())
	owner := actor.UserID
	if actor.IsService {
		owner = r.URL.Query().Get("owner_id")
	}
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	page = min(max(page, 1), 1_000_000)
	var total int
	if err := s.db.QueryRowContext(r.Context(), `SELECT count(*) FROM media WHERE $1 = '' OR owner_id = $1`, owner).Scan(&total); err != nil {
		return err
	}
	rows, err := s.db.QueryContext(r.Context(), `SELECT `+columns+` FROM media WHERE $1 = '' OR owner_id = $1 ORDER BY created_at DESC, id LIMIT 25 OFFSET $2`, owner, (page-1)*25)
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []kit.M{}
	for rows.Next() {
		m, err := scan(rows)
		if err != nil {
			return err
		}
		list = append(list, s.summary(m))
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return kit.JSON(w, http.StatusOK, kit.M{"data": list, "meta": kit.M{"page": page, "last_page": max(1, (total+24)/25), "total": total}})
}

func (s *service) show(w http.ResponseWriter, r *http.Request) error {
	m, err := s.owned(r)
	if err != nil {
		return err
	}
	return kit.JSON(w, http.StatusOK, kit.M{"data": s.summary(m)})
}

// send streams a file with headers that keep a browser from running it.
func (s *service) send(w http.ResponseWriter, r *http.Request, m media, key, name, mime string) error {
	disk := s.disks[m.Disk]
	if disk == nil {
		return errors.New("disk " + m.Disk + " is not configured")
	}
	file, err := disk.Get(r.Context(), key)
	if err != nil {
		return err
	}
	defer file.Close()
	// Only images and PDFs render in the browser; everything else downloads.
	disposition := "attachment"
	if strings.HasPrefix(mime, "image/") || mime == "application/pdf" {
		disposition = "inline"
	}
	safe := strings.Map(func(c rune) rune {
		if c > unicode.MaxASCII || c < ' ' || c == '"' || c == '\\' {
			return -1
		}
		return c
	}, name)
	if safe == "" {
		safe = "file"
	}
	header := w.Header()
	header.Set("Content-Type", mime)
	header.Set("Content-Disposition", disposition+`; filename="`+safe+`"`)
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox")
	http.ServeContent(w, r, "", time.Time{}, file)
	return nil
}

func (s *service) download(w http.ResponseWriter, r *http.Request) error {
	m, err := s.owned(r)
	if err != nil {
		return err
	}
	return s.send(w, r, m, m.Path, m.Name, m.Mime)
}

func (s *service) thumbnail(w http.ResponseWriter, r *http.Request) error {
	m, err := s.owned(r)
	if err != nil {
		return err
	}
	if !m.Thumbnail.Valid {
		return kit.NotFound()
	}
	return s.send(w, r, m, m.Thumbnail.String, "thumbnail.jpg", "image/jpeg")
}

func (s *service) public(w http.ResponseWriter, r *http.Request) error {
	m, err := s.find(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	if m.Visibility != "public" {
		return kit.NotFound()
	}
	return s.send(w, r, m, m.Path, m.Name, m.Mime)
}

// The link is signed without the host, so it stays valid behind a reverse proxy.
func (s *service) signature(id, expires string) string {
	mac := hmac.New(sha256.New, s.c.AppKey)
	mac.Write([]byte("/api/signed/" + id + "?expires=" + expires))
	return hex.EncodeToString(mac.Sum(nil))
}

// sign makes a short-lived link for <img src> and downloads, where no Authorization header can be sent.
func (s *service) sign(w http.ResponseWriter, r *http.Request) error {
	m, err := s.owned(r)
	if err != nil {
		return err
	}
	if len(s.c.AppKey) == 0 {
		return errors.New("APP_KEY is not set")
	}
	at := time.Now().Add(signedURLMinutes * time.Minute)
	expires := strconv.FormatInt(at.Unix(), 10)
	url := s.c.URL + "/api/signed/" + m.ID + "?expires=" + expires + "&signature=" + s.signature(m.ID, expires)
	return kit.JSON(w, http.StatusOK, kit.M{"data": kit.M{"url": url, "expires_at": at.UTC().Format("2006-01-02T15:04:05-07:00")}})
}

func (s *service) signed(w http.ResponseWriter, r *http.Request) error {
	id, expires := r.PathValue("id"), r.URL.Query().Get("expires")
	at, err := strconv.ParseInt(expires, 10, 64)
	if err != nil || len(s.c.AppKey) == 0 || time.Now().Unix() > at || !hmac.Equal([]byte(r.URL.Query().Get("signature")), []byte(s.signature(id, expires))) {
		return kit.Fail(http.StatusForbidden, "Invalid signature.")
	}
	m, err := s.find(r.Context(), id)
	if err != nil {
		return err
	}
	return s.send(w, r, m, m.Path, m.Name, m.Mime)
}

func (s *service) destroy(w http.ResponseWriter, r *http.Request) error {
	m, err := s.owned(r)
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(r.Context(), `DELETE FROM media WHERE id = $1`, m.ID); err != nil {
		return err
	}
	if disk := s.disks[m.Disk]; disk != nil {
		for _, key := range []string{m.Path, m.Thumbnail.String} {
			if key == "" {
				continue
			}
			if err := disk.Delete(r.Context(), key); err != nil {
				slog.Error("could not delete a stored file", "key", key, "error", err)
			}
		}
	}
	return kit.NoContent(w)
}
