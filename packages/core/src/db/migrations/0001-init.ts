import type { MigrationStep } from '../database-context.js';
import { SCHEMA_V1_CORE_DDL } from './0001-core-ddl.js';
import { SCHEMA_V1_RUNTIME_DDL } from './0001-runtime-ddl.js';

export const MIGRATION_0001_INIT: MigrationStep = {
  version: 1,
  name: '0001_init_core_schema',
  up(ctx) {
    ctx.exec(SCHEMA_V1_CORE_DDL);
    ctx.exec(SCHEMA_V1_RUNTIME_DDL);
  },
};
