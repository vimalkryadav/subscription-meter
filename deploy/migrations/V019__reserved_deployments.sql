-- An extra account can be reserved for one member: nobody else is ever routed to it, and that member
-- uses it only when the shared accounts of the same kind cannot serve (out of quota, cooling down or busy).
ALTER TABLE routing_deployments ADD COLUMN IF NOT EXISTS reserved_for VARCHAR(36);
