CREATE TABLE IF NOT EXISTS key_profiles (
  id VARCHAR(36) PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '',
  rpm INTEGER CHECK (rpm > 0), concurrency INTEGER CHECK (concurrency > 0),
  account_mode VARCHAR(12) NOT NULL CHECK (CASE account_mode WHEN 'in_order' THEN TRUE WHEN 'rotate' THEN TRUE ELSE FALSE END),
  paid_fallback_enabled BOOLEAN NOT NULL, paid_weekly_budget_usd NUMERIC(18,6) CHECK (paid_weekly_budget_usd >= 0),
  archived_at TIMESTAMP WITH TIME ZONE,
  created_by VARCHAR(100) NOT NULL, updated_by VARCHAR(100) NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS key_profile_deployments (
  profile_id VARCHAR(36) NOT NULL REFERENCES key_profiles(id),
  deployment_id VARCHAR(40) NOT NULL, position INTEGER NOT NULL,
  PRIMARY KEY(profile_id,deployment_id)
);
INSERT INTO key_profiles(id,name,rpm,concurrency,account_mode,paid_fallback_enabled,paid_weekly_budget_usd,created_by,updated_by)
VALUES ('default','Default',120,10,'rotate',TRUE,100.00,'migration:V028','migration:V028'),
       ('admin','Admin',NULL,NULL,'rotate',TRUE,NULL,'migration:V028','migration:V028')
ON CONFLICT DO NOTHING;

-- Snapshot only once, including when an administrator later clears the entire list.
INSERT INTO key_profile_deployments(profile_id,deployment_id,position)
SELECT 'default',id,CASE WHEN id='claude-primary' THEN 0 ELSE 1 END FROM routing_deployments
WHERE id IN ('claude-primary','codex-primary') AND kind IN ('anthropic','codex')
AND NOT EXISTS (SELECT 1 FROM coordination_locks WHERE name='key_profiles_seeded')
ON CONFLICT DO NOTHING;
INSERT INTO key_profile_deployments(profile_id,deployment_id,position)
SELECT 'admin',id,ROW_NUMBER() OVER (ORDER BY priority,id)-1 FROM routing_deployments
WHERE enabled AND kind IN ('anthropic','codex')
AND NOT EXISTS (SELECT 1 FROM coordination_locks WHERE name='key_profiles_seeded')
ON CONFLICT DO NOTHING;
INSERT INTO coordination_locks(name) VALUES ('key_profiles_seeded') ON CONFLICT DO NOTHING;

ALTER TABLE members ADD COLUMN IF NOT EXISTS gateway_key_profile_id VARCHAR(36) REFERENCES key_profiles(id);
ALTER TABLE member_gateway_keys ADD COLUMN IF NOT EXISTS profile_id VARCHAR(36) REFERENCES key_profiles(id);
UPDATE members SET gateway_key_profile_id=CASE WHEN managed_by_account IS NULL THEN 'default' ELSE 'admin' END
WHERE gateway_key_profile_id IS NULL;
UPDATE member_gateway_keys k SET profile_id=CASE WHEN EXISTS
  (SELECT 1 FROM members m WHERE m.id=k.member_id AND m.managed_by_account IS NOT NULL)
  THEN 'admin' ELSE 'default' END WHERE profile_id IS NULL;
ALTER TABLE members ALTER COLUMN gateway_key_profile_id SET DEFAULT 'default';
ALTER TABLE members ALTER COLUMN gateway_key_profile_id SET NOT NULL;
ALTER TABLE member_gateway_keys ALTER COLUMN profile_id SET DEFAULT 'default';
ALTER TABLE member_gateway_keys ALTER COLUMN profile_id SET NOT NULL;
ALTER TABLE broker_calls ADD COLUMN IF NOT EXISTS profile_id VARCHAR(36);
CREATE INDEX IF NOT EXISTS broker_calls_profile_time ON broker_calls(profile_id,created_at);
