CREATE TABLE IF NOT EXISTS bytkey_schemas (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS bytkey_redemptions (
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

CREATE INDEX IF NOT EXISTS bytkey_redemptions_redeemedAt_id
  ON bytkey_redemptions (redeemedAt, id);

CREATE INDEX IF NOT EXISTS bytkey_schemas_definition_name
  ON bytkey_schemas (json_extract(definition, '$.name'));
