-- Stores ask for stock; the warehouse allocates it and reserves specific batches.
-- Reserved units are still physically in the warehouse (they leave in a shipment, next step),
-- but nobody else can have them.

ALTER TABLE stock
    ADD COLUMN reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
    -- The database itself refuses to reserve more units than are on the shelf.
    ADD CONSTRAINT stock_reserved_within_quantity CHECK (reserved <= quantity);

CREATE TABLE store_requests (
    id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id   integer NOT NULL REFERENCES locations (id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE request_lines (
    id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id   integer NOT NULL REFERENCES store_requests (id),
    product_id   integer NOT NULL REFERENCES products (id),
    requested    integer NOT NULL CHECK (requested > 0),
    -- NULL while waiting; set once by an allocation run (0 when nothing was left).
    allocated    integer CHECK (allocated >= 0 AND allocated <= requested),
    allocated_at timestamptz,
    CHECK ((allocated IS NULL) = (allocated_at IS NULL)),
    UNIQUE (request_id, product_id)
);

-- Allocation looks for waiting lines of one product; this index finds them without a full scan.
CREATE INDEX request_lines_waiting ON request_lines (product_id, id) WHERE allocated IS NULL;

CREATE TABLE reservations (
    id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_line_id integer NOT NULL REFERENCES request_lines (id),
    location_id     integer NOT NULL,
    batch_id        integer NOT NULL,
    quantity        integer NOT NULL CHECK (quantity > 0),
    status          text    NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED')),
    FOREIGN KEY (location_id, batch_id) REFERENCES stock (location_id, batch_id)
);

CREATE INDEX reservations_request_line_id ON reservations (request_line_id);
CREATE INDEX reservations_location_batch ON reservations (location_id, batch_id);
