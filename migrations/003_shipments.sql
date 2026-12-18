-- Shipments carry reserved stock from the warehouse to a store:
--   PICKED      everything reserved for the store is gathered; units are still in the warehouse
--   IN_TRANSIT  the truck has left; units are off the warehouse shelf and "on the road"
--   RECEIVED    the store has counted what arrived; anything short is recorded as lost

CREATE TABLE shipments (
    id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    from_location_id integer NOT NULL REFERENCES locations (id),
    to_location_id   integer NOT NULL REFERENCES locations (id),
    status           text    NOT NULL CHECK (status IN ('PICKED', 'IN_TRANSIT', 'RECEIVED')),
    created_at       timestamptz NOT NULL DEFAULT now(),
    dispatched_at    timestamptz,
    received_at      timestamptz,
    CHECK (from_location_id <> to_location_id),
    -- The timestamps must match the status, so a half-updated shipment can't be stored.
    CHECK (
        (status = 'PICKED'     AND dispatched_at IS NULL     AND received_at IS NULL) OR
        (status = 'IN_TRANSIT' AND dispatched_at IS NOT NULL AND received_at IS NULL) OR
        (status = 'RECEIVED'   AND dispatched_at IS NOT NULL AND received_at IS NOT NULL)
    )
);

-- One line per batch: the store counts boxes by the batch code printed on them.
CREATE TABLE shipment_lines (
    shipment_id integer NOT NULL REFERENCES shipments (id),
    batch_id    integer NOT NULL REFERENCES batches (id),
    quantity    integer NOT NULL CHECK (quantity > 0),
    -- NULL until the store has counted; never more than was sent.
    received    integer CHECK (received >= 0 AND received <= quantity),
    PRIMARY KEY (shipment_id, batch_id)
);

CREATE INDEX shipment_lines_batch_id ON shipment_lines (batch_id);

ALTER TABLE reservations ADD COLUMN shipment_id integer REFERENCES shipments (id);
ALTER TABLE reservations DROP CONSTRAINT reservations_status_check;
ALTER TABLE reservations ADD CONSTRAINT reservations_status_check CHECK (status IN ('RESERVED', 'SHIPPED'));
ALTER TABLE reservations ADD CONSTRAINT reservations_shipped_has_shipment CHECK (status = 'RESERVED' OR shipment_id IS NOT NULL);
CREATE INDEX reservations_shipment_id ON reservations (shipment_id);

-- New movement kinds. Which side counts depends on the kind:
--   RECEIPT   into to_location (supplier delivery)
--   DISPATCH  out of from_location, onto the road
--   DELIVERY  off the road, into to_location
--   LOSS      off the road, gone (counted short at the store)
ALTER TABLE movements DROP CONSTRAINT movements_kind_check;
ALTER TABLE movements ADD CONSTRAINT movements_kind_check CHECK (kind IN ('RECEIPT', 'DISPATCH', 'DELIVERY', 'LOSS'));
ALTER TABLE movements ADD COLUMN shipment_id integer REFERENCES shipments (id);
ALTER TABLE movements ADD CONSTRAINT movements_shipment_kinds CHECK ((kind = 'RECEIPT') = (shipment_id IS NULL));
CREATE INDEX movements_shipment_id ON movements (shipment_id);
