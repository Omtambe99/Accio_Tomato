-- SHA-256 of the request that created the order. A repeated Idempotency-Key must come with the same
-- request. Orders from before this migration have none and are not checked.
ALTER TABLE orders ADD COLUMN request_hash TEXT;
