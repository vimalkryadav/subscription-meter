-- Only unfinished operations are ever looked up by (completed, observed_at); every finished row
-- (all 5 million of them) sat in that index for nothing. A partial index keeps only the unfinished
-- ones, so it stays tiny. No row is changed or removed.
CREATE INDEX IF NOT EXISTS audit_operations_incomplete ON audit_operations(observed_at) WHERE completed=FALSE;
DROP INDEX IF EXISTS audit_operations_pending;
