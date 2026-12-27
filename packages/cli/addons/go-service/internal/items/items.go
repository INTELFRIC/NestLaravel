// Package items is the example module: replace it with your own domain.
package items

import (
	"database/sql"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"service/internal/events"
	"service/internal/gateway"
)

type Item struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"created_at"`
}

type Handler struct {
	DB              *sql.DB
	Producer, Topic string
}

// Routes are under /api/v1/{{service}}, the path the gateway forwards.
func (h Handler) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/{{service}}", h.list)
	mux.HandleFunc("POST /api/v1/{{service}}", h.create)
}

// Every query is scoped to the signed tenant and user.
func (h Handler) list(w http.ResponseWriter, r *http.Request) {
	who := gateway.From(r.Context())
	rows, err := h.DB.QueryContext(r.Context(), `SELECT id, name, created_at FROM items WHERE tenant_id = $1 AND owner_id = $2 ORDER BY created_at DESC LIMIT 50`, who.TenantID, who.UserID)
	if err != nil {
		fail(w, err)
		return
	}
	defer rows.Close()
	list := []Item{}
	for rows.Next() {
		var item Item
		if err := rows.Scan(&item.ID, &item.Name, &item.CreatedAt); err != nil {
			fail(w, err)
			return
		}
		list = append(list, item)
	}
	if err := rows.Err(); err != nil {
		fail(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"success": true, "data": list})
}

func (h Handler) create(w http.ResponseWriter, r *http.Request) {
	who := gateway.From(r.Context())
	if who.UserID == "" {
		reply(w, http.StatusUnauthorized, map[string]any{"success": false, "message": "Unauthenticated."})
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	if json.NewDecoder(r.Body).Decode(&input) != nil || strings.TrimSpace(input.Name) == "" || len(input.Name) > 200 {
		reply(w, http.StatusUnprocessableEntity, map[string]any{"success": false, "message": "name is required (at most 200 characters)."})
		return
	}
	item := Item{ID: events.NewID(), Name: strings.TrimSpace(input.Name), CreatedAt: time.Now().UTC()}

	// The row and its event commit together, or neither does.
	tx, err := h.DB.BeginTx(r.Context(), nil)
	if err != nil {
		fail(w, err)
		return
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(r.Context(), `INSERT INTO items (id, owner_id, tenant_id, name, created_at) VALUES ($1, $2, $3, $4, $5)`, item.ID, who.UserID, who.TenantID, item.Name, item.CreatedAt)
	if err == nil {
		err = events.Publish(r.Context(), tx, h.Producer, h.Topic, events.Event{
			Type: "{{snake}}.created", AggregateType: "{{snake}}", AggregateID: item.ID,
			Payload:  map[string]any{"id": item.ID, "name": item.Name, "owner_id": who.UserID},
			TenantID: who.TenantID, CorrelationID: who.CorrelationID,
		})
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		fail(w, err)
		return
	}
	reply(w, http.StatusCreated, map[string]any{"success": true, "data": item})
}

// Details stay in the log; callers only learn that it failed.
func fail(w http.ResponseWriter, err error) {
	slog.Error("request failed", "error", err)
	reply(w, http.StatusInternalServerError, map[string]any{"success": false, "message": "Server error."})
}

func reply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
