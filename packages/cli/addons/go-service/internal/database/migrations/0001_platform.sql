-- Single-use gateway nonces, shared by every replica.
CREATE TABLE gateway_nonces (
    nonce      text PRIMARY KEY,
    expires_at timestamptz NOT NULL
);

-- Events are stored here in the same transaction as the change they describe.
CREATE TABLE outbox_messages (
    id           bigserial PRIMARY KEY,
    event_id     uuid NOT NULL UNIQUE,
    event_type   text NOT NULL,
    aggregate_id text NOT NULL,
    topic        text NOT NULL,
    payload      jsonb NOT NULL,
    status       text NOT NULL DEFAULT 'pending', -- pending | published | failed
    attempts     integer NOT NULL DEFAULT 0,
    last_error   text,
    available_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_messages_due ON outbox_messages (available_at, id) WHERE status = 'pending';

-- One row per handled event, written in the handler's transaction.
CREATE TABLE inbox_events (
    consumer     text NOT NULL,
    event_id     text NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);
