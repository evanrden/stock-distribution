-- A picked shipment can be cancelled (e.g. a batch on it has become too short-dated to send).
-- Its reservations are released: the units go back to free stock, and the request lines keep
-- only what is still reserved for them.

ALTER TABLE shipments ADD COLUMN cancelled_at timestamptz;

-- Replace the status and status/timestamp checks to allow CANCELLED. The second one was created
-- without a name, so look it up by what it checks.
ALTER TABLE shipments DROP CONSTRAINT shipments_status_check;
DO $$
DECLARE name text;
BEGIN
    SELECT conname INTO STRICT name
    FROM pg_constraint
    WHERE conrelid = 'shipments'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%dispatched_at%';
    EXECUTE format('ALTER TABLE shipments DROP CONSTRAINT %I', name);
END $$;

ALTER TABLE shipments
    ADD CONSTRAINT shipments_status_check CHECK (status IN ('PICKED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED')),
    ADD CONSTRAINT shipments_timestamps_match_status CHECK (
        (status = 'PICKED'     AND dispatched_at IS NULL     AND received_at IS NULL     AND cancelled_at IS NULL) OR
        (status = 'IN_TRANSIT' AND dispatched_at IS NOT NULL AND received_at IS NULL     AND cancelled_at IS NULL) OR
        (status = 'RECEIVED'   AND dispatched_at IS NOT NULL AND received_at IS NOT NULL AND cancelled_at IS NULL) OR
        (status = 'CANCELLED'  AND dispatched_at IS NULL     AND received_at IS NULL     AND cancelled_at IS NOT NULL)
    );

ALTER TABLE reservations DROP CONSTRAINT reservations_status_check;
ALTER TABLE reservations ADD CONSTRAINT reservations_status_check CHECK (status IN ('RESERVED', 'SHIPPED', 'RELEASED'));
