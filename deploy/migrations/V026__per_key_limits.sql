ALTER TABLE members ADD COLUMN IF NOT EXISTS gateway_key_rpm INTEGER;
ALTER TABLE members ADD COLUMN IF NOT EXISTS gateway_key_concurrency INTEGER;
ALTER TABLE member_gateway_keys ADD COLUMN IF NOT EXISTS rpm INTEGER;
ALTER TABLE member_gateway_keys ADD COLUMN IF NOT EXISTS concurrency INTEGER;
ALTER TABLE gateway_admissions ADD COLUMN IF NOT EXISTS gateway_key_id VARCHAR(36);
CREATE INDEX IF NOT EXISTS admission_member_key_time ON gateway_admissions(member_id, gateway_key_id, admitted_at);

UPDATE members SET gateway_key_rpm=rpm WHERE gateway_key_rpm IS NULL;
UPDATE members SET gateway_key_concurrency=concurrency_limit WHERE gateway_key_concurrency IS NULL;
UPDATE member_gateway_keys k SET rpm=(SELECT m.rpm FROM members m WHERE m.id=k.member_id) WHERE k.rpm IS NULL;
UPDATE member_gateway_keys k SET concurrency=(SELECT m.concurrency_limit FROM members m WHERE m.id=k.member_id) WHERE k.concurrency IS NULL;
