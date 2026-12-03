CREATE TABLE IF NOT EXISTS schemas (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS redemptions (
  id TEXT PRIMARY KEY,
  schemaID TEXT NOT NULL,
  data TEXT NOT NULL,
  extra TEXT,
  redeemedAt INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS bytkey_migrations (
  version INTEGER PRIMARY KEY,
  appliedAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS redemptions_redeemedAt_id ON redemptions (redeemedAt, id);

CREATE INDEX IF NOT EXISTS schemas_definition_name ON schemas (json_extract(definition, '$.name'));

INSERT OR IGNORE INTO bytkey_migrations (version, appliedAt)
VALUES (1, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
