CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  capacity      INT NOT NULL DEFAULT 1 CHECK (capacity >= 1),
  active_load   INT NOT NULL DEFAULT 0,
  lat           DOUBLE PRECISION CHECK (lat BETWEEN -90 AND 90),
  lng           DOUBLE PRECISION CHECK (lng BETWEEN -180 AND 180),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_load_within_capacity CHECK (active_load >= 0 AND active_load <= capacity),
  CONSTRAINT users_coords_paired CHECK ((lat IS NULL) = (lng IS NULL))
);

CREATE TABLE orders (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID NOT NULL REFERENCES users (id),
  restaurant_id    UUID NOT NULL REFERENCES users (id),
  rider_id         UUID REFERENCES users (id),
  status           TEXT NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status   TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID', 'FAILED')),
  total            NUMERIC(12, 2) NOT NULL CHECK (total >= 0),
  items            JSONB NOT NULL,
  pickup_lat       DOUBLE PRECISION NOT NULL CHECK (pickup_lat BETWEEN -90 AND 90),
  pickup_lng       DOUBLE PRECISION NOT NULL CHECK (pickup_lng BETWEEN -180 AND 180),
  dropoff_lat      DOUBLE PRECISION NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  dropoff_lng      DOUBLE PRECISION NOT NULL CHECK (dropoff_lng BETWEEN -180 AND 180),
  delivery_address TEXT,
  -- Stored as "{callerId}:{Idempotency-Key}", so callers cannot collide with each other.
  idempotency_key  TEXT UNIQUE,
  surge_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.0 CHECK (surge_multiplier >= 1),
  batch_group_id   UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at      TIMESTAMPTZ,
  ready_at         TIMESTAMPTZ,
  assigned_at      TIMESTAMPTZ,
  picked_up_at     TIMESTAMPTZ,
  delivered_at     TIMESTAMPTZ,
  cancelled_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  status_history   JSONB NOT NULL DEFAULT '[]',
  CONSTRAINT orders_progress_requires_payment
    CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status = 'PAID'),
  CONSTRAINT orders_pickup_requires_rider
    CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);

CREATE INDEX idx_orders_customer ON orders (customer_id, created_at DESC);
CREATE INDEX idx_orders_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX idx_orders_rider ON orders (rider_id) WHERE rider_id IS NOT NULL;
-- The dispatch recovery sweep looks for exactly these rows.
CREATE INDEX idx_orders_awaiting_rider ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE dispatch_offers (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id       UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id       UUID NOT NULL REFERENCES users (id),
  status         TEXT NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
  expires_at     TIMESTAMPTZ NOT NULL,
  attempt_number INT NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at   TIMESTAMPTZ
);

-- An order can never have two riders, nor two open offers, whatever the application does.
CREATE UNIQUE INDEX uq_one_accepted_offer_per_order ON dispatch_offers (order_id) WHERE status = 'ACCEPTED';
CREATE UNIQUE INDEX uq_one_pending_offer_per_order ON dispatch_offers (order_id) WHERE status = 'PENDING';
CREATE INDEX idx_offers_order ON dispatch_offers (order_id);
CREATE INDEX idx_offers_rider_pending ON dispatch_offers (rider_id) WHERE status = 'PENDING';

CREATE TABLE processed_webhooks (
  event_id     TEXT PRIMARY KEY,
  event_type   TEXT NOT NULL,
  order_id     UUID REFERENCES orders (id),
  payload      JSONB NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
