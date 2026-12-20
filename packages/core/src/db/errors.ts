import { YiDotError } from '@yidot/protocol';

export class SchemaDowngradeError extends YiDotError {
  readonly currentVersion: number;
  readonly supportedVersion: number;

  constructor(currentVersion: number, supportedVersion: number) {
    super(
      'SCHEMA_DOWNGRADE_REFUSED',
      `Database schema v${currentVersion} is newer than supported v${supportedVersion}; refusing downgrade`,
      500,
      { currentVersion, supportedVersion },
    );
    this.name = 'SchemaDowngradeError';
    this.currentVersion = currentVersion;
    this.supportedVersion = supportedVersion;
  }
}

export class SchemaBackupError extends YiDotError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('SCHEMA_BACKUP_FAILED', message, 500, details);
    this.name = 'SchemaBackupError';
  }
}
