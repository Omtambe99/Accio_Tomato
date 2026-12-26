-- Batching reads a rider's open orders for every dispatch candidate.
CREATE INDEX idx_orders_rider_open ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
-- The recovery sweep looks for offers whose timeout job was lost.
CREATE INDEX idx_offers_pending_expiry ON dispatch_offers (expires_at) WHERE status = 'PENDING';
