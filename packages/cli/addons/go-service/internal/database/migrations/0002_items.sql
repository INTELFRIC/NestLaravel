CREATE TABLE items (
    id         uuid PRIMARY KEY,
    owner_id   text NOT NULL,
    tenant_id  text NOT NULL DEFAULT '',
    name       text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX items_owner ON items (tenant_id, owner_id, created_at DESC);
