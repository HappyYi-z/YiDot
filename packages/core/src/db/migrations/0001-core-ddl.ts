export const SCHEMA_V1_CORE_DDL = `
-- L7: Persistence & Governance (3 tables)
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY CHECK(version > 0),
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_config (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK(json_valid(value_json)),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT,
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at DESC);

-- L6: Security, Approvals & Usage (7 tables)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
  status TEXT NOT NULL CHECK(status IN ('active', 'disabled', 'deleted')),
  permissions_json TEXT NOT NULL CHECK(json_valid(permissions_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);

CREATE TABLE IF NOT EXISTS invite_codes (
  code TEXT PRIMARY KEY,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK(max_uses > 0),
  uses_count INTEGER NOT NULL DEFAULT 0 CHECK(uses_count >= 0),
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest) = 64),
  resource_id TEXT,
  response_json TEXT NOT NULL CHECK(json_valid(response_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_user_id, scope, request_id)
);

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('session', 'handoff', 'workspace')),
  scope_id TEXT NOT NULL,
  allowed_tools_json TEXT NOT NULL CHECK(json_valid(allowed_tools_json)),
  max_calls INTEGER NOT NULL CHECK(max_calls >= 0),
  calls_used INTEGER NOT NULL DEFAULT 0 CHECK(calls_used >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grants_scope ON grants(scope_kind, scope_id);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  grant_id TEXT REFERENCES grants(id) ON DELETE SET NULL,
  operation_kind TEXT NOT NULL,
  target_descriptor TEXT NOT NULL,
  source_runtime TEXT NOT NULL CHECK(source_runtime IN ('coding', 'durable')),
  source_key TEXT NOT NULL,
  intent_json TEXT NOT NULL CHECK(json_valid(intent_json)),
  parameters_digest TEXT NOT NULL CHECK(length(parameters_digest) = 64),
  arguments_ciphertext TEXT NOT NULL,
  fence_epoch INTEGER NOT NULL DEFAULT 0 CHECK(fence_epoch >= 0),
  state TEXT NOT NULL CHECK(state IN (
    'pending', 'approved', 'denied', 'dispatching', 'completed', 'uncertain', 'cancelled'
  )),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  dispatched_at TEXT,
  dispatch_owner TEXT,
  settled_at TEXT,
  result_ciphertext TEXT,
  result_digest TEXT,
  resolution TEXT,
  UNIQUE(session_id, source_runtime, source_key),
  CHECK(state NOT IN ('dispatching', 'completed') OR (dispatched_at IS NOT NULL AND dispatch_owner IS NOT NULL)),
  CHECK((result_ciphertext IS NULL) = (result_digest IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_approvals_session_state ON approvals(session_id, state);

CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider_id TEXT,
  model_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_read_tokens >= 0),
  pricing_status TEXT NOT NULL CHECK(pricing_status IN ('priced', 'unpriced')),
  cost_usd REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_records(user_id, created_at DESC);

-- L2: Identity & Capabilities (4 tables)
CREATE TABLE IF NOT EXISTS dots (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  avatar_emoji TEXT,
  avatar_color TEXT,
  avatar_shape TEXT,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  prompts_json TEXT NOT NULL CHECK(json_valid(prompts_json)),
  policy_json TEXT NOT NULL CHECK(json_valid(policy_json)),
  identity_hash TEXT NOT NULL CHECK(length(identity_hash) = 64),
  status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dots_one_default_per_user
  ON dots(owner_user_id) WHERE is_default = 1 AND status = 'active';

CREATE TABLE IF NOT EXISTS dot_prompt_versions (
  id TEXT PRIMARY KEY,
  dot_id TEXT NOT NULL REFERENCES dots(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version >= 1),
  prompts_json TEXT NOT NULL CHECK(json_valid(prompts_json)),
  identity_hash TEXT NOT NULL CHECK(length(identity_hash) = 64),
  created_at TEXT NOT NULL,
  UNIQUE(dot_id, version)
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('system', 'user', 'workspace')),
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK(transport IN ('stdio', 'streamable-http')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  shared INTEGER NOT NULL DEFAULT 0 CHECK(shared IN (0, 1)),
  config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  secrets_ciphertext TEXT,
  policy_json TEXT NOT NULL CHECK(json_valid(policy_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  api_kind TEXT NOT NULL CHECK(api_kind IN ('anthropic-messages', 'openai-completions')),
  base_url TEXT NOT NULL,
  default_model TEXT NOT NULL,
  api_key_ciphertext TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
