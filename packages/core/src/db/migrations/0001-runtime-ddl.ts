export const SCHEMA_V1_RUNTIME_DDL = `
-- L1: Workspaces, Sessions, Messages, Rooms & Channel Seam (8 tables)
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dot_id TEXT NOT NULL REFERENCES dots(id),
  name TEXT NOT NULL,
  dir_name TEXT NOT NULL UNIQUE,
  execution_mode TEXT NOT NULL CHECK(execution_mode IN ('container', 'host')),
  interaction_mode TEXT NOT NULL DEFAULT 'assistant' CHECK(interaction_mode IN ('assistant', 'proactive')),
  is_home INTEGER NOT NULL DEFAULT 0 CHECK(is_home IN (0, 1)),
  custom_cwd TEXT,
  mount_config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(mount_config_json)),
  env_ciphertext TEXT,
  onboarding_state TEXT NOT NULL DEFAULT 'pending' CHECK(onboarding_state IN ('pending', 'claimed', 'completed', 'skipped')),
  onboarding_revision INTEGER NOT NULL DEFAULT 0 CHECK(onboarding_revision >= 0),
  memory_store_revision INTEGER NOT NULL DEFAULT 0 CHECK(memory_store_revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_one_home_per_user
  ON workspaces(owner_user_id) WHERE is_home = 1;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  engine_kind TEXT NOT NULL CHECK(engine_kind IN ('coding', 'durable')),
  runtime_state TEXT NOT NULL CHECK(runtime_state IN ('provisioning', 'ready', 'blocked')),
  provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
  config_fingerprint TEXT NOT NULL,
  runtime_revision INTEGER NOT NULL DEFAULT 1 CHECK(runtime_revision >= 1),
  fence_epoch INTEGER NOT NULL DEFAULT 0 CHECK(fence_epoch >= 0),
  channel_owner_address TEXT,
  next_pull_cursor_json TEXT,
  committed_cursor_json TEXT,
  origin_kind TEXT CHECK(origin_kind IN ('private', 'room_handoff', 'goal', 'schedule')),
  origin_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('session', 'room')),
  scope_id TEXT NOT NULL,
  sender_kind TEXT NOT NULL CHECK(sender_kind IN ('user', 'dot', 'system')),
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  content TEXT NOT NULL,
  attachments_json TEXT,
  channel_context_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_scope_time ON messages(scope_kind, scope_id, created_at, id);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  member_kind TEXT NOT NULL CHECK(member_kind IN ('user', 'dot')),
  member_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner', 'member', 'participant')),
  added_at TEXT NOT NULL,
  PRIMARY KEY (room_id, member_kind, member_id)
);

CREATE TABLE IF NOT EXISTS channel_accounts (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  display_name TEXT NOT NULL,
  default_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  credentials_ciphertext TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_bindings (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_account_id TEXT NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  external_address TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  routing_mode TEXT NOT NULL CHECK(routing_mode IN ('single_session', 'thread_map')),
  activation_mode TEXT NOT NULL CHECK(activation_mode IN ('always', 'when_mentioned', 'disabled')),
  audience_mode TEXT NOT NULL CHECK(audience_mode IN ('everyone', 'owner_only')),
  owner_external_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(channel_account_id, external_address)
);

CREATE TABLE IF NOT EXISTS channel_deliveries (
  id TEXT PRIMARY KEY,
  channel_account_id TEXT NOT NULL REFERENCES channel_accounts(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
  idempotency_key TEXT NOT NULL UNIQUE,
  external_address TEXT NOT NULL,
  turn_id TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  status TEXT NOT NULL CHECK(status IN (
    'pending', 'claimed', 'sending', 'delivered', 'uncertain', 'failed', 'cancelled'
  )),
  provider_message_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  lease_owner TEXT,
  lease_expires_at TEXT,
  error_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- L3: Workspace Memory (2 base tables + 1 FTS5 virtual table)
CREATE TABLE IF NOT EXISTS memory_items (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('fact', 'decision', 'lesson', 'open_loop')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  canonical_key TEXT,
  is_reserved_platform INTEGER NOT NULL DEFAULT 0 CHECK(is_reserved_platform IN (0, 1)),
  status TEXT NOT NULL CHECK(status IN ('active', 'proposed', 'conflicted', 'superseded', 'deleted')),
  importance REAL NOT NULL DEFAULT 0.5 CHECK(importance >= 0 AND importance <= 1),
  confidence REAL NOT NULL DEFAULT 1.0 CHECK(confidence >= 0 AND confidence <= 1),
  valid_from TEXT,
  valid_until TEXT,
  expires_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_reserved_key
  ON memory_items(workspace_id, canonical_key)
  WHERE is_reserved_platform = 1 AND canonical_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memory_workspace_status ON memory_items(workspace_id, status);

CREATE TABLE IF NOT EXISTS memory_versions (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  change_type TEXT NOT NULL CHECK(change_type IN ('create', 'update', 'forget')),
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
  provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)),
  created_at TEXT NOT NULL,
  UNIQUE(memory_id, revision)
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  memory_id UNINDEXED,
  workspace_id UNINDEXED,
  title,
  content,
  canonical_key,
  tokenize='trigram'
);

-- L5: Schedules & Durable Long-Running Tasks (6 tables)
CREATE TABLE IF NOT EXISTS input_receipts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest) = 64),
  submission_id INTEGER,
  answer_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK(state IN ('admitted', 'submitted', 'completed', 'failed')),
  failure_json TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(session_id, request_id)
);

CREATE TABLE IF NOT EXISTS queue_controls (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  expected_queue_digest TEXT NOT NULL CHECK(length(expected_queue_digest) = 64),
  command_json TEXT NOT NULL CHECK(json_valid(command_json)),
  command_digest TEXT NOT NULL CHECK(length(command_digest) = 64),
  state TEXT NOT NULL CHECK(state IN ('pending', 'applied', 'rejected')),
  reason TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT,
  UNIQUE(session_id, request_id)
);

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('cron', 'interval', 'once')),
  spec TEXT NOT NULL,
  context_mode TEXT NOT NULL CHECK(context_mode IN ('session', 'isolated')),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active', 'paused', 'deleted')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  definition_snapshot_json TEXT NOT NULL CHECK(json_valid(definition_snapshot_json)),
  status TEXT NOT NULL CHECK(status IN (
    'queued', 'running', 'completed', 'failed', 'cancelled', 'missed'
  )),
  notification_status TEXT NOT NULL DEFAULT 'pending' CHECK(notification_status IN (
    'pending', 'delivered', 'skipped', 'failed'
  )),
  lease_owner TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  error_text TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_status ON schedule_runs(status, created_at);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  objective TEXT NOT NULL,
  criteria_json TEXT NOT NULL CHECK(json_valid(criteria_json)),
  frozen_context_digest TEXT NOT NULL CHECK(length(frozen_context_digest) = 64),
  state TEXT NOT NULL CHECK(state IN ('active', 'paused', 'completed', 'cancelled', 'failed')),
  budget_max_runs INTEGER NOT NULL CHECK(budget_max_runs > 0),
  runs_used INTEGER NOT NULL DEFAULT 0 CHECK(runs_used >= 0),
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_json)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin_kind TEXT NOT NULL CHECK(origin_kind IN ('room', 'goal')),
  origin_id TEXT NOT NULL,
  source_message_id TEXT,
  target_dot_id TEXT NOT NULL REFERENCES dots(id),
  session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES grants(id),
  state TEXT NOT NULL CHECK(state IN ('pending', 'running', 'paused', 'completed', 'cancelled', 'failed', 'uncertain')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Database-Level Hard Invariant Triggers
CREATE TRIGGER IF NOT EXISTS trg_sessions_engine_immutable
BEFORE UPDATE OF engine_kind ON sessions
WHEN NEW.engine_kind IS NOT OLD.engine_kind
BEGIN
  SELECT RAISE(ABORT, 'sessions.engine_kind is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_approvals_intent_immutable
BEFORE UPDATE OF
  id, owner_user_id, session_id, operation_kind, target_descriptor,
  source_runtime, source_key, intent_json, parameters_digest,
  arguments_ciphertext, created_at, expires_at
ON approvals
WHEN NEW.id IS NOT OLD.id
  OR NEW.owner_user_id IS NOT OLD.owner_user_id
  OR NEW.session_id IS NOT OLD.session_id
  OR NEW.operation_kind IS NOT OLD.operation_kind
  OR NEW.target_descriptor IS NOT OLD.target_descriptor
  OR NEW.source_runtime IS NOT OLD.source_runtime
  OR NEW.source_key IS NOT OLD.source_key
  OR NEW.intent_json IS NOT OLD.intent_json
  OR NEW.parameters_digest IS NOT OLD.parameters_digest
  OR NEW.arguments_ciphertext IS NOT OLD.arguments_ciphertext
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'Approval intent is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_approvals_dispatch_immutable
BEFORE UPDATE OF dispatched_at, dispatch_owner ON approvals
WHEN OLD.dispatched_at IS NOT NULL
  AND (NEW.dispatched_at IS NOT OLD.dispatched_at OR NEW.dispatch_owner IS NOT OLD.dispatch_owner)
BEGIN
  SELECT RAISE(ABORT, 'Approval dispatch identity is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_approvals_result_immutable
BEFORE UPDATE OF result_ciphertext, result_digest ON approvals
WHEN OLD.result_ciphertext IS NOT NULL
  AND (NEW.result_ciphertext IS NOT OLD.result_ciphertext OR NEW.result_digest IS NOT OLD.result_digest)
BEGIN
  SELECT RAISE(ABORT, 'Approval result receipt is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_approvals_state_transition
BEFORE UPDATE OF state ON approvals
WHEN NEW.state != OLD.state AND NOT (
  (OLD.state = 'pending' AND NEW.state IN ('approved', 'denied', 'cancelled')) OR
  (OLD.state = 'approved' AND NEW.state IN ('dispatching', 'denied', 'cancelled')) OR
  (OLD.state = 'dispatching' AND NEW.state IN ('completed', 'uncertain'))
)
BEGIN
  SELECT RAISE(ABORT, 'Invalid approval state transition');
END;
`;
