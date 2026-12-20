import { MIGRATION_0001_INIT } from './migrations/0001-init.js';
import { MIGRATION_0002_DURABLE_FENCING } from './migrations/0002-durable-fencing.js';
import { MIGRATION_0003_AUDIT_APPEND_ONLY } from './migrations/0003-audit-append-only.js';
import type { MigrationStep } from './database-context.js';

export {
  DatabaseContext,
  type DatabaseOpenOptions,
  type MigrationResult,
  type MigrationStep,
  type SqliteSynchronousMode,
  type TransactionMode,
} from './database-context.js';
export { SchemaBackupError, SchemaDowngradeError } from './errors.js';

export const CORE_MIGRATIONS: readonly MigrationStep[] = [
  MIGRATION_0001_INIT,
  MIGRATION_0002_DURABLE_FENCING,
  MIGRATION_0003_AUDIT_APPEND_ONLY,
];
export const CURRENT_SCHEMA_VERSION = 3;
