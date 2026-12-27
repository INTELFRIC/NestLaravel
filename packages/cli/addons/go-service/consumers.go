package main

import "service/internal/events"

// Events from other services this one reacts to. Add the topics, then a handler per event type, e.g.:
//
//	var topics = []string{"orders.events"}
//	var handlers = map[string]events.Handler{
//		"orders.created": func(ctx context.Context, tx *sql.Tx, e events.Envelope) error { ... },
//	}
var (
	topics   = []string{}
	handlers = map[string]events.Handler{}
)
