package kit

import (
	"crypto/tls"
	"encoding/base64"
	"errors"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"strings"
	"time"
)

// SendMail sends a plain text message through MAIL_HOST. STARTTLS is used when the server offers it;
// port 465 uses TLS from the start.
func SendMail(to, subject, body string) error {
	recipient, err := mail.ParseAddress(to)
	if err != nil {
		return err
	}
	from := &mail.Address{Name: Env("MAIL_FROM_NAME", ""), Address: Env("MAIL_FROM_ADDRESS", "noreply@example.com")}
	host, port := Env("MAIL_HOST", "127.0.0.1"), Env("MAIL_PORT", "1025")
	if strings.ContainsAny(subject, "\r\n") {
		subject = strings.Join(strings.Fields(subject), " ")
	}
	encoded := base64.StdEncoding.EncodeToString([]byte(body))
	var lines strings.Builder
	for len(encoded) > 76 {
		lines.WriteString(encoded[:76] + "\r\n")
		encoded = encoded[76:]
	}
	lines.WriteString(encoded)
	message := "From: " + from.String() + "\r\nTo: " + recipient.String() +
		"\r\nSubject: " + mime.QEncoding.Encode("utf-8", subject) +
		"\r\nDate: " + time.Now().Format(time.RFC1123Z) +
		"\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + lines.String() + "\r\n"

	address := net.JoinHostPort(host, port)
	conn, err := net.DialTimeout("tcp", address, 10*time.Second)
	if err != nil {
		return err
	}
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	if port == "465" {
		conn = tls.Client(conn, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
	}
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		conn.Close()
		return err
	}
	defer client.Close()
	if ok, _ := client.Extension("STARTTLS"); ok && port != "465" {
		if err := client.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
			return err
		}
	}
	if user := Env("MAIL_USERNAME", ""); user != "" {
		if ok, _ := client.Extension("AUTH"); !ok {
			return errors.New("the mail server does not accept a login")
		}
		// PlainAuth refuses to send the password over an unencrypted connection.
		if err := client.Auth(smtp.PlainAuth("", user, Env("MAIL_PASSWORD", ""), host)); err != nil {
			return err
		}
	}
	if err := client.Mail(from.Address); err != nil {
		return err
	}
	if err := client.Rcpt(recipient.Address); err != nil {
		return err
	}
	w, err := client.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write([]byte(message)); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return client.Quit()
}
