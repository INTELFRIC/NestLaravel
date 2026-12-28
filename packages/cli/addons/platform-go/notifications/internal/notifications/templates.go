// Package notifications is the service itself: change it as you like.
package notifications

var channels = []string{"email", "sms", "in_app"}

type template struct{ subject, body string }

// Plain text; {{name}} is replaced from the "data" of the request.
var templates = map[string]template{
	"welcome":       {"Welcome, {{name}}", "Hi {{name}},\n\nYour account is ready."},
	"order_shipped": {"Order {{order}} is on its way", "Your order {{order}} has shipped."},
}
