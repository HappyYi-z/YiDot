import { MIGRATION_0001_INIT } from './migrations/0001-init.js';
import type { MigrationStep } from './database-context.js';

export {
  DatabaseContext,
  type DatabaseOpenOptions,
  type MigrationResult,
  type MigrationStep,
  type TransactionMode,
} from './database-context.js';
export { SchemaBackupError, SchemaDowngradeError } from './errors.js';

export const CORE_MIGRATIONS: readonly MigrationStep[] = [MIGRATION_0001_INIT];
export const CURRENT_SCHEMA_VERSION = 1 as const;
