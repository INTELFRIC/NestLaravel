// Package platform calls the platform services (auth, media, notifications).
package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// User is the signed-in user behind an access token.
type User struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Email         string   `json:"email"`
	Roles         []string `json:"roles"`
	EmailVerified bool     `json:"email_verified"`
}

// Message is one notification request. Use Template, or Subject and Body.
type Message struct {
	Channels       []string       `json:"channels"`
	UserID         string         `json:"user_id,omitempty"`
	Email          string         `json:"email,omitempty"`
	Phone          string         `json:"phone,omitempty"`
	Template       string         `json:"template,omitempty"`
	Subject        string         `json:"subject,omitempty"`
	Body           string         `json:"body,omitempty"`
	Data           map[string]any `json:"data,omitempty"`
	IdempotencyKey string         `json:"idempotency_key,omitempty"`
}

var client = &http.Client{Timeout: 10 * time.Second}

// CurrentUser returns nil without an error when the token is invalid or signed out.
func CurrentUser(ctx context.Context, accessToken string) (*User, error) {
	if accessToken == "" {
		return nil, nil
	}
	var user User
	status, err := call(ctx, http.MethodGet, "AUTH", "auth/me", "", nil, accessToken, &user)
	if status == http.StatusUnauthorized {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &user, nil
}

// Notify queues a notification on every requested channel.
func Notify(ctx context.Context, message Message) error {
	body, err := json.Marshal(message)
	if err != nil {
		return err
	}
	_, err = call(ctx, http.MethodPost, "NOTIFICATIONS", "notifications/send", "application/json", bytes.NewReader(body), "", nil)
	return err
}

// Upload stores a file for a user and returns its media id.
func Upload(ctx context.Context, ownerID, path, visibility string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()

	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	part, err := form.CreateFormFile("file", filepath.Base(path))
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(part, file); err != nil {
		return "", err
	}
	_ = form.WriteField("owner_id", ownerID)
	_ = form.WriteField("visibility", visibility)
	if err := form.Close(); err != nil {
		return "", err
	}

	var media struct {
		ID string `json:"id"`
	}
	_, err = call(ctx, http.MethodPost, "MEDIA", "media", form.FormDataContentType(), &body, "", &media)
	return media.ID, err
}

// SignedURL returns a temporary link to a private file.
func SignedURL(ctx context.Context, mediaID string) (string, error) {
	var link struct {
		URL string `json:"url"`
	}
	_, err := call(ctx, http.MethodPost, "MEDIA", "media/"+mediaID+"/signed-url", "", nil, "", &link)
	return link.URL, err
}

// call reads PLATFORM_<service>_URL and _KEY, and decodes the "data" member into out.
func call(ctx context.Context, method, service, path, contentType string, body io.Reader, token string, out any) (int, error) {
	base := strings.TrimRight(os.Getenv("PLATFORM_"+service+"_URL"), "/")
	if base == "" {
		return 0, fmt.Errorf("platform: PLATFORM_%s_URL is not set", service)
	}
	request, err := http.NewRequestWithContext(ctx, method, base+"/api/"+path, body)
	if err != nil {
		return 0, err
	}
	request.Header.Set("Accept", "application/json")
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	} else if key := os.Getenv("PLATFORM_" + service + "_KEY"); key != "" {
		request.Header.Set("X-Api-Key", key)
	}

	response, err := client.Do(request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		return response.StatusCode, fmt.Errorf("platform: %s answered %s", path, response.Status)
	}
	if out == nil {
		return response.StatusCode, nil
	}
	return response.StatusCode, json.NewDecoder(response.Body).Decode(&struct {
		Data any `json:"data"`
	}{Data: out})
}
