// {{service}}-service: an internal Go microservice behind the NestLaravel gateway.
//
//	service serve [--port=8001]   HTTP API
//	service outbox                publish stored events to Kafka
//	service consume               handle events from other services
//	service migrate
package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"service/internal/config"
	"service/internal/database"
	"service/internal/events"
	"service/internal/gateway"
	"service/internal/items"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	if err := run(os.Args[1:]); err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	command := "serve"
	if len(args) > 0 {
		command, args = args[0], args[1:]
	}
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	port := flags.String("port", "80", "HTTP port")
	host := flags.String("host", "127.0.0.1", "HTTP address")
	if err := flags.Parse(args); err != nil {
		return err
	}

	c := config.Load()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	db, err := database.Open(c.DatabaseURL)
	if err != nil {
		return err
	}
	defer db.Close()

	switch command {
	case "migrate":
		return database.Migrate(ctx, db)

	case "serve":
		// Locally the schema follows the code; in production run "migrate" as a release step.
		if c.Env == "local" {
			if err := database.Migrate(ctx, db); err != nil {
				return err
			}
		}
		nonces := gateway.PostgresNonces{DB: db}
		go nonces.Prune(ctx)

		api := http.NewServeMux()
		items.Handler{DB: db, Producer: c.Name, Topic: c.Topic}.Routes(api)
		root := http.NewServeMux()
		root.HandleFunc("GET /up", func(w http.ResponseWriter, r *http.Request) {
			if err := db.PingContext(r.Context()); err != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
			}
		})
		root.Handle("/api/", gateway.Verify(c.Secrets, c.SignatureTTL, nonces, api))

		server := &http.Server{Addr: *host + ":" + *port, Handler: root, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 75 * time.Second}
		go func() {
			<-ctx.Done()
			wait, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_ = server.Shutdown(wait)
		}()
		slog.Info("listening", "address", server.Addr)
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil

	case "outbox", "consume":
		if !c.KafkaEnabled || (command == "consume" && len(topics) == 0) {
			slog.Info("nothing to do: Kafka is disabled or no topics are subscribed", "command", command)
			<-ctx.Done()
			return nil
		}
		writer, err := events.NewWriter(c)
		if err != nil {
			return err
		}
		defer writer.Close()
		if command == "outbox" {
			events.Outbox{DB: db, Writer: writer, MaxAttempts: c.OutboxMaxAttempts, DLQSuffix: c.DLQSuffix}.Run(ctx)
			return nil
		}
		reader, err := events.NewReader(c, topics)
		if err != nil {
			return err
		}
		defer reader.Close()
		return events.Consumer{DB: db, DeadLetter: writer, Group: c.GroupID, DLQSuffix: c.DLQSuffix, Retries: c.ConsumerRetries, Backoff: 200 * time.Millisecond, Handlers: handlers}.Run(ctx, reader)

	default:
		return errors.New("unknown command " + command + " (serve, outbox, consume, migrate)")
	}
}
