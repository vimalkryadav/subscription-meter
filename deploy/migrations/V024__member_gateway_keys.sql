-- Preserve the existing gateway key and its sealed setup token in members.
ALTER TABLE members ADD COLUMN IF NOT EXISTS gateway_key_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE members ADD COLUMN IF NOT EXISTS gateway_key_label VARCHAR(100) NOT NULL DEFAULT 'Default';
ALTER TABLE members ADD COLUMN IF NOT EXISTS gateway_key_preferred_deployment VARCHAR(40);

-- Additional keys are one-time reveal: only a digest is stored. Revoked rows retain
-- their stable IDs and labels for attribution. Deployment IDs are soft references:
-- removing a deployment must not delete a key, and the router ignores missing hints.
CREATE TABLE IF NOT EXISTS member_gateway_keys (
  id VARCHAR(36) PRIMARY KEY,
  member_id VARCHAR(36) NOT NULL REFERENCES members(id),
  label VARCHAR(100) NOT NULL,
  key_hash VARCHAR(64) NOT NULL UNIQUE,
  key_prefix VARCHAR(16) NOT NULL,
  preferred_deployment VARCHAR(40),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TIMESTAMP WITH TIME ZONE
);
CREATE INDEX IF NOT EXISTS member_gateway_keys_member ON member_gateway_keys(member_id, revoked_at);

ALTER TABLE requests ADD COLUMN IF NOT EXISTS gateway_key_id VARCHAR(36);
ALTER TABLE request_details ADD COLUMN IF NOT EXISTS gateway_key_id VARCHAR(36);
ALTER TABLE gateway_access ADD COLUMN IF NOT EXISTS gateway_key_id VARCHAR(36);
CREATE INDEX IF NOT EXISTS requests_member_gateway_key_time ON requests(member_id, gateway_key_id, started_at);
