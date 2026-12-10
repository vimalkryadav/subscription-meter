-- A reserved account can either stay exclusive to its member (the default, unchanged behaviour for every
-- existing row) or be lent to everyone else when it has spare quota: other members are routed to it only
-- after the shared subscriptions of the same priority, before the paid API key, and only while its tightest
-- quota window is below reserved_spare_below_percent, so its member keeps the remaining headroom.
ALTER TABLE routing_deployments ADD COLUMN IF NOT EXISTS reserved_exclusive BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE routing_deployments ADD COLUMN IF NOT EXISTS reserved_spare_below_percent INTEGER NOT NULL DEFAULT 80;
