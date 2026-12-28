package events

import (
	"crypto/tls"
	"fmt"
	"strings"
	"time"

	"github.com/segmentio/kafka-go"
	"github.com/segmentio/kafka-go/sasl"
	"github.com/segmentio/kafka-go/sasl/plain"
	"github.com/segmentio/kafka-go/sasl/scram"

	"service/internal/config"
)

func security(c config.Config) (*tls.Config, sasl.Mechanism, error) {
	var secure *tls.Config
	if strings.HasSuffix(c.SecurityProtocol, "ssl") {
		secure = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	if !strings.HasPrefix(c.SecurityProtocol, "sasl") {
		return secure, nil, nil
	}
	var mechanism sasl.Mechanism
	var err error
	switch c.SASLMechanism {
	case "PLAIN":
		mechanism = plain.Mechanism{Username: c.SASLUsername, Password: c.SASLPassword}
	case "SCRAM-SHA-256":
		mechanism, err = scram.Mechanism(scram.SHA256, c.SASLUsername, c.SASLPassword)
	case "SCRAM-SHA-512":
		mechanism, err = scram.Mechanism(scram.SHA512, c.SASLUsername, c.SASLPassword)
	default:
		err = fmt.Errorf("unsupported KAFKA_SASL_MECHANISM %q", c.SASLMechanism)
	}
	return secure, mechanism, err
}

// NewWriter waits for all replicas and partitions by aggregate id, like the PHP producer (librdkafka).
func NewWriter(c config.Config) (*kafka.Writer, error) {
	secure, mechanism, err := security(c)
	if err != nil {
		return nil, err
	}
	return &kafka.Writer{
		Addr:                   kafka.TCP(c.Brokers...),
		Balancer:               &kafka.CRC32Balancer{},
		RequiredAcks:           kafka.RequireAll,
		BatchTimeout:           10 * time.Millisecond,
		// As the PHP producer (librdkafka) does: the broker decides whether the topic may be created, and
		// production brokers turn that off and provision topics themselves.
		AllowAutoTopicCreation: true,
		Transport:              &kafka.Transport{TLS: secure, SASL: mechanism},
	}, nil
}

// NewReader joins the consumer group. Offsets are committed by the consumer, after the work is done.
func NewReader(c config.Config, topics []string) (*kafka.Reader, error) {
	secure, mechanism, err := security(c)
	if err != nil {
		return nil, err
	}
	return kafka.NewReader(kafka.ReaderConfig{
		Brokers:     c.Brokers,
		GroupID:     c.GroupID,
		GroupTopics: topics,
		StartOffset: kafka.FirstOffset,
		Dialer:      &kafka.Dialer{Timeout: 10 * time.Second, TLS: secure, SASLMechanism: mechanism},
	}), nil
}
