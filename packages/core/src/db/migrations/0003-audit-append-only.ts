import type { MigrationStep } from '../database-context.js';

const SCHEMA_V3_AUDIT_APPEND_ONLY_DDL = `
CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END;
`;

export const MIGRATION_0003_AUDIT_APPEND_ONLY: MigrationStep = {
  version: 3,
  name: '0003_audit_append_only',
  up(ctx) {
    ctx.exec(SCHEMA_V3_AUDIT_APPEND_ONLY_DDL);
  },
};
