-- A store app that loses its connection after sending a request doesn't know if it arrived, so it
-- sends it again. With the same Idempotency-Key header, the second copy returns the first result
-- instead of creating a duplicate request.

ALTER TABLE store_requests
    ADD COLUMN idempotency_key text CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,100}$'),
    -- A fingerprint of the body, to refuse the same key being reused for a different request.
    ADD COLUMN request_hash text,
    ADD CONSTRAINT store_requests_key_has_hash CHECK ((idempotency_key IS NULL) = (request_hash IS NULL));

-- Keys are unique per store. This index is also what stops two copies sent at the same moment:
-- the second INSERT waits for the first, then fails, and the code returns the first one instead.
CREATE UNIQUE INDEX store_requests_idempotency ON store_requests (store_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
