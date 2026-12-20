import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { DatabaseContext } from '@yidot/core';
import { parseSessionId } from '@yidot/protocol';
import { DurableOwnershipRegistry } from '../../dist/index.js';

const [, , mode, mainDbPath, sessionDbPath, sessionIdRaw] = process.argv;
const sessionId = parseSessionId(sessionIdRaw);

const mainDb = DatabaseContext.open({ path: mainDbPath, synchronous: 'NORMAL' });
const ownership = new DurableOwnershipRegistry(mainDb);

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

const lease = ownership.acquire(sessionId, sessionDbPath);
const now = new Date().toISOString();

if (mode === 'hold_lock') {
  process.stdout.write(`READY:${lease.fenceEpoch}\n`);
  setInterval(() => {}, 60_000);
} else if (mode === 'crash_f02_admitted') {
  const payloadJson = JSON.stringify({ content: 'f02 payload', whenBusy: 'followUp' });
  mainDb
    .prepareCached(
      `INSERT INTO input_receipts(id, session_id, request_id, payload_json, payload_digest, state, fence_epoch, created_at)
       VALUES ('in_f02', ?, 'req_f02', ?, ?, 'admitted', ?, ?)`,
    )
    .run(sessionId, payloadJson, sha256(payloadJson), lease.fenceEpoch, now);
  process.stdout.write(`READY:${lease.fenceEpoch}\n`);
  setInterval(() => {}, 60_000);
} else if (mode === 'crash_f03_native_submitted') {
  const payloadJson = JSON.stringify({ content: 'f03 payload', whenBusy: 'followUp' });
  mainDb
    .prepareCached(
      `INSERT INTO input_receipts(id, session_id, request_id, payload_json, payload_digest, state, fence_epoch, created_at)
       VALUES ('in_f03_proc', ?, 'req_f03_proc', ?, ?, 'admitted', ?, ?)`,
    )
    .run(sessionId, payloadJson, sha256(payloadJson), lease.fenceEpoch, now);

  const storage = await openNodeSqliteStorage(lease.canonicalDatabasePath);
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  const conv = await harness.root(BACKGROUND_CONTEXT);
  const sub = await conv.submit(
    { requestId: 'req_f03_proc', type: 'input', content: 'f03 payload' },
    BACKGROUND_CONTEXT,
  );
  // Intentionally do NOT update mainDb input_receipts -> parent kills us with SIGKILL!
  process.stdout.write(`READY:${lease.fenceEpoch}:${Number(sub.id)}\n`);
  setInterval(() => {}, 60_000);
} else if (mode === 'crash_f07_dispatching') {
  mainDb
    .prepareCached(
      `INSERT INTO approvals(
         id, owner_user_id, session_id, operation_kind, target_descriptor,
         source_runtime, source_key, intent_json, parameters_digest,
         arguments_ciphertext, fence_epoch, state, created_at, expires_at,
         decided_at, dispatched_at, dispatch_owner
       ) VALUES (
         'ap_f07_proc', 'user_1', ?, 'mcp.call', 'srv:danger',
         'durable', 'k_f07', '{"ok":true}', ?, 'cipher', ?, 'dispatching', ?, '2099-01-01T00:00:00.000Z',
         ?, ?, 'worker-killed'
       )`,
    )
    .run(sessionId, sha256('args-f07'), lease.fenceEpoch, now, now, now);
  process.stdout.write(`READY:${lease.fenceEpoch}\n`);
  setInterval(() => {}, 60_000);
} else if (mode === 'gc_retain') {
  // Drop local `lease` variable reference; only `ownership` registry retains the coordinator.
  if (typeof global.gc === 'function') {
    for (let i = 0; i < 6; i++) {
      void Buffer.alloc(4 * 1024 * 1024);
      global.gc();
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  process.stdout.write(`READY:${lease.fenceEpoch}\n`);
  process.stdin.resume();
  process.stdin.on('data', () => {
    ownership.releaseAll();
    mainDb.close();
    process.stdout.write('RELEASED\n');
    process.exit(0);
  });
} else {
  // Unused import guard
  void DatabaseSync;
  process.exit(2);
}
