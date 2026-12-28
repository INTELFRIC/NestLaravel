CREATE TABLE media (
    id             uuid PRIMARY KEY,
    owner_id       text NOT NULL,
    disk           text NOT NULL,
    path           text NOT NULL,
    thumbnail_path text,
    name           text NOT NULL,
    mime           text NOT NULL,
    size           bigint NOT NULL,
    visibility     text NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_owner ON media (owner_id, created_at DESC);

CREATE TABLE rate_limits (
    key        text PRIMARY KEY,
    hits       integer NOT NULL,
    expires_at timestamptz NOT NULL
);
