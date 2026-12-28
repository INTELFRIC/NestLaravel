CREATE TABLE notifications (
    id              uuid PRIMARY KEY,
    user_id         text,
    channel         text NOT NULL,
    recipient       text,
    subject         text NOT NULL,
    body            text NOT NULL,
    status          text NOT NULL DEFAULT 'queued', -- queued | sent | failed
    error           text,
    idempotency_key text UNIQUE,
    attempts        integer NOT NULL DEFAULT 0,
    available_at    timestamptz NOT NULL DEFAULT now(),
    sent_at         timestamptz,
    read_at         timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_inbox ON notifications (user_id, channel, created_at DESC);
CREATE INDEX notifications_due ON notifications (available_at) WHERE status = 'queued';

CREATE TABLE preferences (
    user_id text NOT NULL,
    channel text NOT NULL,
    enabled boolean NOT NULL,
    PRIMARY KEY (user_id, channel)
);

CREATE TABLE rate_limits (
    key        text PRIMARY KEY,
    hits       integer NOT NULL,
    expires_at timestamptz NOT NULL
);
