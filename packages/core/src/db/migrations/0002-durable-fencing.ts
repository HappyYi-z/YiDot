import type { MigrationStep } from '../database-context.js';

const SCHEMA_V2_DURABLE_FENCING_DDL = `
ALTER TABLE input_receipts
  ADD COLUMN fence_epoch INTEGER NOT NULL DEFAULT 0 CHECK(fence_epoch >= 0);

ALTER TABLE queue_controls
  ADD COLUMN fence_epoch INTEGER NOT NULL DEFAULT 0 CHECK(fence_epoch >= 0);

CREATE TRIGGER IF NOT EXISTS trg_sessions_fence_monotonic
BEFORE UPDATE OF fence_epoch ON sessions
WHEN NEW.fence_epoch < OLD.fence_epoch
BEGIN
  SELECT RAISE(ABORT, 'sessions.fence_epoch must be monotonic');
END;

CREATE TRIGGER IF NOT EXISTS trg_input_receipts_fence_insert
BEFORE INSERT ON input_receipts
WHEN NEW.fence_epoch != (SELECT fence_epoch FROM sessions WHERE id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'STALE_FENCE_EPOCH: input_receipts insert');
END;

CREATE TRIGGER IF NOT EXISTS trg_input_receipts_fence_update
BEFORE UPDATE ON input_receipts
WHEN NEW.fence_epoch != (SELECT fence_epoch FROM sessions WHERE id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'STALE_FENCE_EPOCH: input_receipts update');
END;

CREATE TRIGGER IF NOT EXISTS trg_queue_controls_fence_insert
BEFORE INSERT ON queue_controls
WHEN NEW.fence_epoch != (SELECT fence_epoch FROM sessions WHERE id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'STALE_FENCE_EPOCH: queue_controls insert');
END;

CREATE TRIGGER IF NOT EXISTS trg_queue_controls_fence_update
BEFORE UPDATE ON queue_controls
WHEN NEW.fence_epoch != (SELECT fence_epoch FROM sessions WHERE id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'STALE_FENCE_EPOCH: queue_controls update');
END;

CREATE TRIGGER IF NOT EXISTS trg_approvals_dispatch_fence
BEFORE UPDATE OF state ON approvals
WHEN OLD.state = 'approved'
  AND NEW.state = 'dispatching'
  AND NEW.fence_epoch != (SELECT fence_epoch FROM sessions WHERE id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'STALE_FENCE_EPOCH: approvals dispatch');
END;

CREATE TRIGGER IF NOT EXISTS trg_goals_terminal_immutable
BEFORE UPDATE OF state ON goals
WHEN OLD.state IN ('completed', 'cancelled', 'failed')
  AND NEW.state != OLD.state
BEGIN
  SELECT RAISE(ABORT, 'Goal terminal state is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_handoffs_terminal_immutable
BEFORE UPDATE OF state ON handoffs
WHEN OLD.state IN ('completed', 'cancelled', 'failed', 'uncertain')
  AND NEW.state != OLD.state
BEGIN
  SELECT RAISE(ABORT, 'Handoff terminal state is immutable');
END;
`;

export const MIGRATION_0002_DURABLE_FENCING: MigrationStep = {
  version: 2,
  name: '0002_durable_fencing_and_terminal_triggers',
  up(ctx) {
    ctx.exec(SCHEMA_V2_DURABLE_FENCING_DDL);
  },
};
