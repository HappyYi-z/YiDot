import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { SchemaBackupError, SchemaDowngradeError } from './errors.js';

export type SqliteSynchronousMode = 'NORMAL' | 'FULL';

export interface DatabaseOpenOptions {
  /** Absolute file path or ':memory:' for ephemeral test databases. */
  path: string;
  /** Directory used to persist verified 0600 pre-migration snapshots. */
  backupDir?: string;
  /** SQLite busy_timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number;
  /** SQLite PRAGMA synchronous mode for file-backed DBs (default: 'FULL' per P1-B). */
  synchronous?: SqliteSynchronousMode;
}

export interface MigrationStep {
  readonly version: number;
  readonly name: string;
  up(ctx: DatabaseContext): void;
}

export interface MigrationResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly number[];
  readonly backupPath: string | null;
}

export type TransactionMode = 'deferred' | 'immediate';

const RecordRowSchema = z.record(z.string(), z.unknown());
const VersionRowSchema = z.object({ version: z.number() });

function escapeSqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export class DatabaseContext {
  readonly dbPath: string;
  private readonly backupDir: string | undefined;
  private readonly db: DatabaseSync;
  private readonly statementCache = new Map<string, StatementSync>();
  private txDepth = 0;
  private closed = false;

  private constructor(
    db: DatabaseSync,
    dbPath: string,
    backupDir?: string,
  ) {
    this.db = db;
    this.dbPath = dbPath;
    this.backupDir = backupDir;
  }

  static open(options: DatabaseOpenOptions): DatabaseContext {
    const isMemory = options.path === ':memory:';
    const resolvedPath = isMemory ? ':memory:' : path.resolve(options.path);
    if (!isMemory) {
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
    }
    const db = new DatabaseSync(resolvedPath);
    const busyTimeout = Math.max(0, options.busyTimeoutMs ?? 5000);
    db.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
    if (!isMemory) {
      const syncMode = options.synchronous ?? 'FULL';
      db.exec('PRAGMA journal_mode = WAL');
      db.exec(`PRAGMA synchronous = ${syncMode}`);
    }
    db.exec('PRAGMA temp_store = MEMORY');
    db.exec('PRAGMA foreign_keys = ON');

    return new DatabaseContext(db, resolvedPath, options.backupDir);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get cachedStatementCount(): number {
    return this.statementCache.size;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('DatabaseContext is already closed');
    }
  }

  exec(sql: string): void {
    this.assertOpen();
    this.db.exec(sql);
  }

  prepareCached(sql: string): StatementSync {
    this.assertOpen();
    const cached = this.statementCache.get(sql);
    if (cached) return cached;
    const stmt = this.db.prepare(sql);
    this.statementCache.set(sql, stmt);
    return stmt;
  }

  pragmaScalar(name: string): unknown {
    this.assertOpen();
    if (!/^[a-z_]+$/i.test(name)) {
      throw new Error(`Invalid PRAGMA name: ${name}`);
    }
    const raw: unknown = this.db.prepare(`PRAGMA ${name}`).get();
    const parsed = RecordRowSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    const firstKey = Object.keys(parsed.data)[0];
    return firstKey !== undefined ? parsed.data[firstKey] : undefined;
  }

  transaction<T>(fn: () => T, mode: TransactionMode = 'deferred'): T {
    this.assertOpen();
    if (this.txDepth === 0) {
      const beginSql = mode === 'immediate' ? 'BEGIN IMMEDIATE' : 'BEGIN DEFERRED';
      this.db.exec(beginSql);
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Best-effort rollback if SQLite already auto-aborted the transaction.
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const spName = `sp_${this.txDepth}`;
    this.db.exec(`SAVEPOINT ${spName}`);
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // Best-effort savepoint cleanup.
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  getSchemaVersion(): number {
    this.assertOpen();
    const exists = this.db
      .prepare(
        `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
      )
      .get();
    if (!exists) return 0;
    const raw: unknown = this.db
      .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
      .get();
    const parsed = VersionRowSchema.parse(raw);
    return parsed.version;
  }

  backupTo(destPath: string): string {
    this.assertOpen();
    const resolved = path.resolve(destPath);
    try {
      fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
      if (fs.existsSync(resolved)) {
        throw new SchemaBackupError(
          `Backup destination already exists: ${resolved}`,
        );
      }
      this.db.exec(`VACUUM INTO ${escapeSqlStringLiteral(resolved)}`);
      try {
        fs.chmodSync(resolved, 0o600);
      } catch {
        // chmod mode bits are advisory on Windows NTFS.
      }
      const probe = new DatabaseSync(resolved, { readOnly: true });
      try {
        const raw: unknown = probe.prepare('PRAGMA quick_check').get();
        const parsed = RecordRowSchema.safeParse(raw);
        const firstVal = parsed.success ? Object.values(parsed.data)[0] : undefined;
        if (firstVal !== 'ok') {
          throw new SchemaBackupError(
            `Backup quick_check failed: ${String(firstVal)}`,
          );
        }
      } finally {
        probe.close();
      }
      return resolved;
    } catch (err) {
      if (err instanceof SchemaBackupError) throw err;
      throw new SchemaBackupError(
        `Failed to create verified SQLite backup: ${err instanceof Error ? err.message : String(err)}`,
        { destPath: resolved },
      );
    }
  }

  migrate(steps: readonly MigrationStep[]): MigrationResult {
    this.assertOpen();
    const sorted = [...steps].sort((a, b) => a.version - b.version);
    let prevVersion = 0;
    for (const step of sorted) {
      if (step.version <= 0) {
        throw new Error(`Migration version must be positive: ${step.version}`);
      }
      if (prevVersion > 0 && step.version <= prevVersion) {
        throw new Error(`Duplicate or non-monotonic migration version: ${step.version}`);
      }
      prevVersion = step.version;
    }

    const latestVersion = sorted.at(-1)?.version ?? 0;
    const currentVersion = this.getSchemaVersion();
    if (currentVersion > latestVersion) {
      throw new SchemaDowngradeError(currentVersion, latestVersion);
    }

    const pending = sorted.filter((s) => s.version > currentVersion);
    if (pending.length === 0) {
      return {
        fromVersion: currentVersion,
        toVersion: currentVersion,
        applied: [],
        backupPath: null,
      };
    }

    let backupPath: string | null = null;
    if (currentVersion > 0 && this.dbPath !== ':memory:') {
      const dir = this.backupDir ?? path.join(path.dirname(this.dbPath), 'backups');
      const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
      const filename = `yidot-v${currentVersion}-to-v${latestVersion}-${stamp}-${process.pid}.sqlite`;
      backupPath = this.backupTo(path.join(dir, filename));
    }

    const applied: number[] = [];
    for (const step of pending) {
      this.transaction(() => {
        step.up(this);
        this.db
          .prepare(
            'INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)',
          )
          .run(step.version, step.name, new Date().toISOString());
      }, 'immediate');
      applied.push(step.version);
    }

    return {
      fromVersion: currentVersion,
      toVersion: latestVersion,
      applied,
      backupPath,
    };
  }

  close(): void {
    if (this.closed) return;
    this.statementCache.clear();
    this.closed = true;
    this.db.close();
  }
}
