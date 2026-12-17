-- Locations (one central warehouse, many stores), products, and stock kept per batch.
-- Quantities are whole units in INTEGER columns. The CHECKs mean that even a bug in the code
-- can't store negative stock.

CREATE TABLE locations (
    id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,20}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
    kind text NOT NULL CHECK (kind IN ('WAREHOUSE', 'STORE'))
);

CREATE TABLE products (
    id   integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sku  text NOT NULL UNIQUE CHECK (sku ~ '^[A-Z0-9-]{3,30}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200)
);

-- A batch is one delivery of one product with one expiry date (the code printed on the box).
CREATE TABLE batches (
    id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    product_id        integer NOT NULL REFERENCES products (id),
    batch_code        text    NOT NULL CHECK (length(batch_code) BETWEEN 1 AND 40),
    expires_on        date    NOT NULL,
    received_quantity integer NOT NULL CHECK (received_quantity > 0),
    received_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (product_id, batch_code)
);

-- How many units of each batch sit at each location right now.
CREATE TABLE stock (
    location_id integer NOT NULL REFERENCES locations (id),
    batch_id    integer NOT NULL REFERENCES batches (id),
    quantity    integer NOT NULL CHECK (quantity >= 0),
    PRIMARY KEY (location_id, batch_id)
);

-- Every change to stock is also written here and never edited, so the current numbers can
-- always be checked against the history.
CREATE TABLE movements (
    id               bigint  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind             text    NOT NULL CHECK (kind IN ('RECEIPT')),
    batch_id         integer NOT NULL REFERENCES batches (id),
    from_location_id integer REFERENCES locations (id),
    to_location_id   integer REFERENCES locations (id),
    quantity         integer NOT NULL CHECK (quantity > 0),
    created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX movements_batch_id ON movements (batch_id);
