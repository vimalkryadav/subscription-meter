-- Claude subscriptions refuse API calls that do not come from Claude Code. This Codex account answers those calls
-- for the profile's keys. Without one, they stay refused.
ALTER TABLE key_profiles ADD COLUMN IF NOT EXISTS script_deployment_id VARCHAR(40);
-- Applied once, so turning it off later is kept.
UPDATE key_profiles SET script_deployment_id='codex-primary'
WHERE EXISTS (SELECT 1 FROM routing_deployments WHERE id='codex-primary' AND kind='codex')
AND NOT EXISTS (SELECT 1 FROM coordination_locks WHERE name='profile_script_calls_seeded');
INSERT INTO coordination_locks(name) VALUES ('profile_script_calls_seeded') ON CONFLICT DO NOTHING;
