CREATE TABLE IF NOT EXISTS device_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        client TEXT NOT NULL,
        client_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        revoked_at TEXT
      );
CREATE INDEX IF NOT EXISTS idx_device_tokens_user_device ON device_tokens(user_id, device_id);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user_revoked ON device_tokens(user_id, revoked_at);
INSERT INTO kysely_migration(name, timestamp)
SELECT '0021_device_tokens', strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE NOT EXISTS (SELECT 1 FROM kysely_migration WHERE name = '0021_device_tokens');
