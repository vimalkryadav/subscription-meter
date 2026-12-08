-- Browser relay: every extension connection and every agent action on a member's browser.
-- Kept like the rest of the audit trail. Typed text and page content are never stored.
CREATE TABLE IF NOT EXISTS browser_events (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  member_id VARCHAR(36) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  device_id VARCHAR(64), device_name VARCHAR(100), session_id VARCHAR(64), tool VARCHAR(80),
  summary VARCHAR(500), ok BOOLEAN, error VARCHAR(500), duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS browser_events_member_at ON browser_events(member_id, at);
