CREATE TABLE users (
    id                uuid PRIMARY KEY,
    name              text NOT NULL,
    email             text NOT NULL UNIQUE,
    password          text NOT NULL,
    roles             jsonb NOT NULL DEFAULT '[]',
    email_verified_at timestamptz,
    totp_secret       text,
    totp_confirmed_at timestamptz,
    totp_last_step    bigint,
    recovery_codes    jsonb,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);

-- One "family" per sign-in; every refresh adds a row and marks the previous one used.
CREATE TABLE refresh_tokens (
    id         bigserial PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    family     uuid NOT NULL,
    token_hash text NOT NULL UNIQUE,
    ip         text,
    user_agent text,
    expires_at timestamptz NOT NULL,
    used_at    timestamptz,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family ON refresh_tokens (family);
CREATE INDEX refresh_tokens_user ON refresh_tokens (user_id);

-- Email verification and password reset links.
CREATE TABLE one_time_tokens (
    id         bigserial PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    purpose    text NOT NULL,
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL
);

CREATE TABLE rate_limits (
    key        text PRIMARY KEY,
    hits       integer NOT NULL,
    expires_at timestamptz NOT NULL
);
