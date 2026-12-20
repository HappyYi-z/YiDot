import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CORE_MIGRATIONS, DatabaseContext } from '@yidot/core';
import {
  parseDotId,
  parseSessionId,
  parseUserId,
  parseWorkspaceId,
  Sha256HexSchema,
  type DotId,
  type SessionId,
  type Sha256Hex,
  type UserId,
  type WorkspaceId,
} from '@yidot/protocol';

export interface SeededDurableEnv {
  readonly dir: string;
  readonly mainDb: DatabaseContext;
  readonly durableDir: string;
  readonly userId: UserId;
  readonly dotId: DotId;
  readonly workspaceId: WorkspaceId;
  readonly defaultFingerprint: Sha256Hex;
  createSession(options?: {
    readonly id?: string;
    readonly engineKind?: 'durable' | 'coding';
    readonly fingerprint?: Sha256Hex;
    readonly originKind?: 'private' | 'room_handoff' | 'goal' | 'schedule';
    readonly originId?: string;
  }): SessionId;
  sessionDbPath(sessionId: SessionId): string;
  cleanup(): void;
}

export function sha256Hex(value: string): Sha256Hex {
  return Sha256HexSchema.parse(crypto.createHash('sha256').update(value, 'utf8').digest('hex'));
}

export function createSeededDurableEnv(): SeededDurableEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-l5-'));
  const durableDir = path.join(dir, 'durable-sessions');
  fs.mkdirSync(durableDir, { recursive: true });
  const mainDb = DatabaseContext.open({
    path: path.join(dir, 'main.sqlite'),
    backupDir: path.join(dir, 'backups'),
    synchronous: 'NORMAL',
  });
  mainDb.migrate(CORE_MIGRATIONS);

  const now = '2026-12-20T00:00:00.000Z';
  const userId = parseUserId('user_1');
  const dotId = parseDotId('dot_1');
  const workspaceId = parseWorkspaceId('ws_1');
  const defaultFingerprint = sha256Hex('default-config-v1');

  mainDb
    .prepareCached(
      `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
       VALUES (?, 'alice', 'Alice', 'hash', 'admin', 'active', '[]', ?, ?)`,
    )
    .run(userId, now, now);

  mainDb
    .prepareCached(
      `INSERT INTO dots(id, owner_user_id, display_name, is_default, version, prompts_json, policy_json, identity_hash, status, created_at, updated_at)
       VALUES (?, ?, 'Assistant', 1, 1, '{}', '{}', ?, 'active', ?, ?)`,
    )
    .run(dotId, userId, defaultFingerprint, now, now);

  mainDb
    .prepareCached(
      `INSERT INTO workspaces(id, owner_user_id, dot_id, name, dir_name, execution_mode, is_home, onboarding_state, memory_store_revision, created_at, updated_at)
       VALUES (?, ?, ?, 'Home', 'home-alice', 'container', 1, 'completed', 0, ?, ?)`,
    )
    .run(workspaceId, userId, dotId, now, now);

  let sessionSeq = 0;

  return {
    dir,
    mainDb,
    durableDir,
    userId,
    dotId,
    workspaceId,
    defaultFingerprint,
    createSession(options) {
      sessionSeq += 1;
      const sid = parseSessionId(options?.id ?? `sess_${sessionSeq}`);
      const engineKind = options?.engineKind ?? 'durable';
      const fp = options?.fingerprint ?? defaultFingerprint;
      mainDb
        .prepareCached(
          `INSERT INTO sessions(
             id, workspace_id, owner_user_id, title, engine_kind, runtime_state,
             config_fingerprint, runtime_revision, fence_epoch, origin_kind, origin_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'ready', ?, 1, 0, ?, ?, ?, ?)`,
        )
        .run(
          sid,
          workspaceId,
          userId,
          `Session ${sessionSeq}`,
          engineKind,
          fp,
          options?.originKind ?? 'private',
          options?.originId ?? null,
          now,
          now,
        );
      return sid;
    },
    sessionDbPath(sessionId) {
      return path.join(durableDir, `${sessionId}.sqlite`);
    },
    cleanup() {
      mainDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
