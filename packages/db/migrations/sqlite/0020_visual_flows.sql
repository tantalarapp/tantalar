CREATE TABLE IF NOT EXISTS automation_flows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 1,
        trigger_type TEXT NOT NULL,
        trigger_key TEXT NOT NULL DEFAULT '',
        definition_json TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT,
        last_status TEXT
      );
CREATE INDEX IF NOT EXISTS idx_automation_flows_enabled_trigger ON automation_flows(enabled, trigger_type, trigger_key);
CREATE TABLE IF NOT EXISTS automation_flow_runs (
        id TEXT PRIMARY KEY,
        flow_id TEXT NOT NULL REFERENCES automation_flows(id) ON DELETE CASCADE,
        correlation_id TEXT NOT NULL,
        causation_id TEXT,
        trigger_event_id TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        steps_json TEXT NOT NULL,
        error_summary TEXT
      );
CREATE INDEX IF NOT EXISTS idx_automation_flow_runs_flow_started ON automation_flow_runs(flow_id, started_at DESC);
INSERT INTO kysely_migration(name, timestamp)
SELECT '0020_visual_flows', strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE NOT EXISTS (SELECT 1 FROM kysely_migration WHERE name = '0020_visual_flows');
