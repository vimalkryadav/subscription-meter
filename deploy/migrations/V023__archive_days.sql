CREATE TABLE IF NOT EXISTS archive_days (
  day DATE NOT NULL,
  export_id VARCHAR(40) NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN ('exported','verified','superseded')),
  remote_path TEXT NOT NULL,
  detail_rows BIGINT NOT NULL,
  event_rows BIGINT NOT NULL,
  blob_rows BIGINT NOT NULL,
  manifest_sha256 VARCHAR(64) NOT NULL,
  checksums TEXT NOT NULL,
  exporter_version VARCHAR(40) NOT NULL,
  exported_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  verified_at TIMESTAMP WITH TIME ZONE,
  PRIMARY KEY (day, export_id)
);
CREATE INDEX IF NOT EXISTS archive_days_state ON archive_days(state, exported_at);
