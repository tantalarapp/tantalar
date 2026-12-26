ALTER TABLE device_tokens ADD COLUMN protocol TEXT NOT NULL DEFAULT 'jellyfin';
INSERT INTO kysely_migration(name, timestamp)
SELECT '0022_device_token_protocol', strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE NOT EXISTS (SELECT 1 FROM kysely_migration WHERE name = '0022_device_token_protocol');
