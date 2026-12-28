package kit

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

var background sync.WaitGroup

// Later runs work after the response, e.g. sending mail. Shutdown waits for it.
func Later(work func()) {
	background.Add(1)
	go func() {
		defer background.Done()
		work()
	}()
}

// Wait blocks until the work given to Later is done.
func Wait() { background.Wait() }

// App is what a service plugs into the shared command line.
type App struct {
	Migrations fs.FS
	// Routes registers under "/api/".
	Routes func(c Config, db *sql.DB, mux *http.ServeMux)
	// Commands are extra subcommands, e.g. "worker".
	Commands map[string]func(ctx context.Context, c Config, db *sql.DB, args []string) error
}

// Run is main: "serve [--port=80]", "migrate", or one of the service's own commands.
func Run(app App) {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	if err := run(app, os.Args[1:]); err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

func run(app App, args []string) error {
	command := "serve"
	if len(args) > 0 {
		command, args = args[0], args[1:]
	}
	c := Load()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	db, err := Open(c.DatabaseURL)
	if err != nil {
		return err
	}
	defer db.Close()

	switch command {
	case "migrate":
		return Migrate(ctx, db, app.Migrations)
	case "serve":
		if c.Env == "local" || Env("RUN_MIGRATIONS", "0") == "1" {
			if err := Migrate(ctx, db, app.Migrations); err != nil {
				return err
			}
		}
		host, port := "127.0.0.1", "80"
		for _, arg := range args {
			if value, ok := strings.CutPrefix(arg, "--port="); ok {
				port = value
			}
			if value, ok := strings.CutPrefix(arg, "--host="); ok {
				host = value
			}
		}
		go Limiter{db}.Prune(ctx)
		server := &http.Server{Addr: host + ":" + port, Handler: Router(app, c, db), ReadHeaderTimeout: 5 * time.Second,
			ReadTimeout: 60 * time.Second, WriteTimeout: 120 * time.Second, IdleTimeout: 75 * time.Second}
		stopped := make(chan struct{})
		go func() {
			defer close(stopped)
			<-ctx.Done()
			wait, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_ = server.Shutdown(wait)
		}()
		slog.Info("listening", "address", server.Addr)
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		<-stopped
		Wait()
		return nil
	}
	if extra, ok := app.Commands[command]; ok {
		return extra(ctx, c, db, args)
	}
	return errors.New("unknown command " + command)
}

// Router is the whole HTTP surface of a service.
func Router(app App, c Config, db *sql.DB) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /up", func(w http.ResponseWriter, r *http.Request) {
		if err := db.PingContext(r.Context()); err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})
	app.Routes(c, db, mux)
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { WriteError(w, NotFound()) })
	return CORS(c.Origins, mux)
}
