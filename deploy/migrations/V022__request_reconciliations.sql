-- One row per request whose usage was rebuilt from its captured response by
-- UsageReconcileMain (see docs/operations.md, "Reconciling interrupted requests").
-- previous_values holds every requests column the tool overwrote, so a
-- reconciliation can be reviewed and reversed. Additive only; nothing is deleted.
CREATE TABLE IF NOT EXISTS request_reconciliations (
  request_id VARCHAR(36) NOT NULL,
  reconciled_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  previous_state VARCHAR(32) NOT NULL,
  new_state VARCHAR(32) NOT NULL,
  classification VARCHAR(16) NOT NULL,
  previous_values TEXT NOT NULL,
  derived_usage TEXT NOT NULL,
  tool_version VARCHAR(40) NOT NULL,
  PRIMARY KEY (request_id, reconciled_at)
);
