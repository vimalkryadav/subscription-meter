CREATE TABLE IF NOT EXISTS connector_settings (
  id VARCHAR(60) PRIMARY KEY,
  enabled BOOLEAN NOT NULL,
  updated_by VARCHAR(100),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT now()
);
