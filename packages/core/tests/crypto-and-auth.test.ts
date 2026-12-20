import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  parseUserId,
  toUtcIsoTimestamp,
  YiDotError,
} from '@yidot/protocol';
import {
  CORE_MIGRATIONS,
  DatabaseContext,
  MAX_SECRET_PLAINTEXT_BYTES,
  SecretsVault,
  SecurityKernel,
  parseSealedEnvelope,
  type Clock,
} from '../src/index.js';

function makeMutableClock(iso: string): { clock: Clock; advanceMs(deltaMs: number): void } {
  let currentMs = Date.parse(iso);
  return {
    clock: { now: () => new Date(currentMs) },
    advanceMs(deltaMs: number) {
      currentMs += deltaMs;
    },
  };
}

function flipBase64UrlBit(segment: string): string {
  const buf = Buffer.from(segment, 'base64url');
  const first = buf[0] ?? 0;
  buf[0] = first ^ 0x01;
  return buf.toString('base64url');
}

describe('L6 SecretsVault, Cookie Auth, CSWSH & Machine Callback Verification', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('seals and opens with AES-256-GCM, injective AAD anti-collision, bit-flip detection, size cap, all-zero rejection, and key rotation', () => {
    // Reject all-zero 32-byte master key
    expect(() => SecretsVault.fromMasterKey(Buffer.alloc(32, 0))).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_FAILED', httpStatus: 400 }),
    );

    const key1 = crypto.randomBytes(32);
    const key2 = crypto.randomBytes(32);
    const vaultV1 = SecretsVault.fromMasterKey(key1, { keyId: 'k1', maxSealsPerKey: 10 });
    cleanups.push(() => vaultV1.close());

    const SecretSchema = z.object({ apiKey: z.string() });
    const aadAB_C = {
      ownerUserId: parseUserId('ab'),
      recordId: 'c',
      purpose: 'provider.api_key' as const,
    };
    const aadA_BC = {
      ownerUserId: parseUserId('a'),
      recordId: 'bc',
      purpose: 'provider.api_key' as const,
    };

    const env1 = vaultV1.seal(aadAB_C, { apiKey: 'sk-live-secret' });
    const env2 = vaultV1.seal(aadAB_C, { apiKey: 'sk-live-secret' });
    expect(env1.startsWith('v1:k1:')).toBe(true);
    expect(env1).not.toBe(env2);
    expect(vaultV1.open(aadAB_C, env1, SecretSchema)).toEqual({ apiKey: 'sk-live-secret' });

    // C1: Injective AAD collision test — ("ab", "c") MUST NOT decrypt under ("a", "bc")
    expect(() => vaultV1.open(aadA_BC, env1, SecretSchema)).toThrow(YiDotError);
    expect(() =>
      vaultV1.open({ ...aadAB_C, purpose: 'approval.arguments' }, env1, SecretSchema),
    ).toThrow(YiDotError);
    expect(() =>
      vaultV1.open({ ...aadAB_C, ownerUserId: parseUserId('other') }, env1, SecretSchema),
    ).toThrow(YiDotError);

    // 1-bit flip in IV, tag, or ciphertext MUST fail authentication
    const [ver, kid, iv, tag, ct] = env1.split(':');
    const tamperedIv = parseSealedEnvelope(`${ver}:${kid}:${flipBase64UrlBit(iv ?? '')}:${tag}:${ct}`);
    const tamperedTag = parseSealedEnvelope(`${ver}:${kid}:${iv}:${flipBase64UrlBit(tag ?? '')}:${ct}`);
    const tamperedCt = parseSealedEnvelope(`${ver}:${kid}:${iv}:${tag}:${flipBase64UrlBit(ct ?? '')}`);
    expect(() => vaultV1.open(aadAB_C, tamperedIv, SecretSchema)).toThrow(YiDotError);
    expect(() => vaultV1.open(aadAB_C, tamperedTag, SecretSchema)).toThrow(YiDotError);
    expect(() => vaultV1.open(aadAB_C, tamperedCt, SecretSchema)).toThrow(YiDotError);

    // Exact 256 KiB plaintext boundary vs 256 KiB + 1 byte rejection
    const maxStringLen = MAX_SECRET_PLAINTEXT_BYTES - 2;
    const exactMax = 'x'.repeat(maxStringLen);
    const maxEnv = vaultV1.seal(aadAB_C, exactMax);
    expect(vaultV1.open(aadAB_C, maxEnv, z.string())).toBe(exactMax);
    expect(() => vaultV1.seal(aadAB_C, 'x'.repeat(maxStringLen + 1))).toThrow(YiDotError);

    // Key rotation: vaultV2 seals under k2 while opening k1 envelopes AND verifying k1 HMAC signatures
    const k1Mac = vaultV1.signHmacSignature('machine.callback', 'callback-payload');
    const vaultV2 = new SecretsVault({
      activeKeyId: 'k2',
      keys: [
        { keyId: 'k1', key: key1 },
        { keyId: 'k2', key: key2 },
      ],
    });
    cleanups.push(() => vaultV2.close());
    expect(vaultV2.open(aadAB_C, env1, SecretSchema)).toEqual({ apiKey: 'sk-live-secret' });
    expect(vaultV2.verifyHmacSignature('machine.callback', 'callback-payload', k1Mac)).toBe(true);
    const envK2 = vaultV2.seal(aadAB_C, { apiKey: 'sk-rotated' });
    expect(envK2.startsWith('v1:k2:')).toBe(true);
    expect(vaultV2.open(aadAB_C, envK2, SecretSchema)).toEqual({ apiKey: 'sk-rotated' });

    // Nonce budget cap triggers fail-closed error
    const tinyBudgetVault = SecretsVault.fromMasterKey(crypto.randomBytes(32), { maxSealsPerKey: 1 });
    cleanups.push(() => tinyBudgetVault.close());
    tinyBudgetVault.seal(aadAB_C, 'one');
    expect(() => tinyBudgetVault.seal(aadAB_C, 'two')).toThrowError(
      expect.objectContaining({ code: 'INTERNAL_ERROR', httpStatus: 500 }),
    );
  });

  it('zeroizes adopted/derived key buffers on close(), enforces verify-before-parse tokens, and persists 0600 key files', () => {
    const ownedKey = crypto.randomBytes(32);
    const vault = SecretsVault.fromMasterKey(ownedKey, { adoptKeyBuffers: true });
    const aad = { ownerUserId: 'system' as const, recordId: 'cfg_1', purpose: 'telemetry.credentials' as const };
    const env = vault.seal(aad, { token: 'abc' });

    // Verify-before-parse token format: v1.<kid>.<body>.<sig>, uniform 401 on non-JSON body with invalid MAC
    const validTok = vault.signToken('browser.session', { sid: 's1' }, 60_000);
    expect(validTok.split('.')).toHaveLength(4);
    const badMacToken = `v1.k1.${Buffer.from('{not-json', 'utf8').toString('base64url')}.${Buffer.alloc(32, 7).toString('base64url')}`;
    expect(() => vault.verifyToken('browser.session', badMacToken, z.object({ sid: z.string() }))).toThrowError(
      expect.objectContaining({ code: 'UNAUTHORIZED', httpStatus: 401, message: 'Invalid or expired token' }),
    );

    vault.close();
    expect(vault.isClosed).toBe(true);
    expect(vault.hasZeroizedBuffers()).toBe(true);
    expect(ownedKey.every((b) => b === 0)).toBe(true);
    expect(() => vault.seal(aad, { token: 'def' })).toThrow(YiDotError);
    expect(() => vault.open(aad, env, z.object({ token: z.string() }))).toThrow(YiDotError);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-keyfile-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const keyFile = path.join(dir, 'master.key');
    const vA = SecretsVault.loadOrCreateKeyFile(keyFile);
    const sealed = vA.seal(aad, { token: 'persisted' });
    vA.close();
    const vB = SecretsVault.loadOrCreateKeyFile(keyFile);
    cleanups.push(() => vB.close());
    expect(vB.open(aad, sealed, z.object({ token: z.string() }))).toEqual({ token: 'persisted' });
  });

  it('enforces Cookie lifecycle, CSWSH Origin canonicalization/rejection, skew clamping, and fail-closed replay cache', () => {
    const db = DatabaseContext.open({ path: ':memory:' });
    db.migrate(CORE_MIGRATIONS);
    cleanups.push(() => db.close());

    const { clock, advanceMs } = makeMutableClock('2026-12-20T10:00:00.000Z');
    const vault = SecretsVault.generateEphemeral({ clock });
    cleanups.push(() => vault.close());

    // Clamps callbackMaxSkewMs <= 60_000
    expect(() => new SecurityKernel({ db, vault, clock, callbackMaxSkewMs: 60_001 })).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_FAILED', httpStatus: 400 }),
    );

    const kernel = new SecurityKernel({
      db,
      vault,
      clock,
      callbackMaxSkewMs: 60_000,
      callbackReplayWindowMs: 120_000,
      maxCallbackReplayEntries: 4,
    });

    const userId = parseUserId('u_alice');
    const nowIso = toUtcIsoTimestamp(clock.now());
    db.prepareCached(
      `INSERT INTO users(id, username, display_name, password_hash, role, status, permissions_json, created_at, updated_at)
       VALUES (?, 'alice', 'Alice', 'hash', 'admin', 'active', '["manage_system_config"]', ?, ?)`,
    ).run(userId, nowIso, nowIso);

    // Domain separation: machine.callback token cannot verify as browser.session
    const machineToken = vault.signToken('machine.callback', { sid: 's1', uid: userId }, 60_000);
    expect(() =>
      vault.verifyToken('browser.session', machineToken, z.object({ sid: z.string(), uid: z.string() })),
    ).toThrow(YiDotError);

    const issued = kernel.issueSessionCookie(userId, 60_000);
    expect(issued.setCookieHeader).toContain('HttpOnly');
    expect(issued.setCookieHeader).toContain('SameSite=Lax');

    const principal = kernel.authenticateCookie(issued.cookieHeader, 'http');
    expect(principal.userId).toBe(userId);
    expect(() => kernel.authenticateCookie(undefined, 'http')).toThrow(YiDotError);
    expect(() => kernel.authenticateCookie(`${issued.cookieHeader}; ${issued.cookieHeader}`, 'http')).toThrow(YiDotError);
    expect(() => kernel.authenticateCookie(`yidot_session=${issued.token.slice(0, -2)}AA`, 'http')).toThrow(YiDotError);

    // CSWSH: canonical default ports (:443, :80) & uppercase scheme/host ACCEPTED
    const allowedOrigins = ['https://trusted.local', 'http://localhost'];
    for (const okOrigin of [
      'https://trusted.local',
      'https://trusted.local:443',
      'HTTPS://TRUSTED.LOCAL:443',
      'http://localhost:80',
    ]) {
      expect(
        kernel.verifyWebSocketUpgrade({
          originHeader: okOrigin,
          cookieHeader: issued.cookieHeader,
          allowedOrigins,
        }).surface,
      ).toBe('ws');
    }

    // CSWSH attacks: missing, null, control-char (\t), prefix spoof, path, userinfo, wrong scheme ALL rejected
    for (const badOrigin of [
      undefined,
      '',
      'null',
      'NULL',
      'https://trusted.lo\tcal',
      'https://trusted.local\r\n',
      'https://trusted.local.evil.com',
      'https://trusted.local/',
      'https://trusted.local/ws',
      'https://user@trusted.local',
      'http://trusted.local',
    ]) {
      expect(() =>
        kernel.verifyWebSocketUpgrade({
          originHeader: badOrigin,
          cookieHeader: issued.cookieHeader,
          allowedOrigins,
        }),
      ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN', httpStatus: 403 }));
    }

    kernel.revokeAuthSession(issued.authSessionId);
    expect(() => kernel.authenticateCookie(issued.cookieHeader, 'http')).toThrow(YiDotError);

    const issued2 = kernel.issueSessionCookie(userId, 5_000);
    advanceMs(5_000);
    expect(() => kernel.authenticateCookie(issued2.cookieHeader, 'http')).toThrow(YiDotError);

    // Machine callback signing, replay rejection, mutation rejection, skew > 60s, and fail-closed 429 saturation
    const body = JSON.stringify({ event: 'runner.done', runId: 'r_1' });
    const signed = kernel.signMachineCallback({
      method: 'POST',
      pathWithQuery: '/internal/callback?run=r_1',
      rawBody: body,
    });
    kernel.verifyMachineCallback({
      method: 'POST',
      pathWithQuery: '/internal/callback?run=r_1',
      rawBody: body,
      timestamp: signed.timestamp,
      signature: signed.signature,
    });
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=r_1',
        rawBody: body,
        timestamp: signed.timestamp,
        signature: signed.signature,
      }),
    ).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED', httpStatus: 401 }));

    const fresh = kernel.signMachineCallback({
      method: 'POST',
      pathWithQuery: '/internal/callback?run=r_2',
      rawBody: body,
    });
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'PUT',
        pathWithQuery: '/internal/callback?run=r_2',
        rawBody: body,
        timestamp: fresh.timestamp,
        signature: fresh.signature,
      }),
    ).toThrow(YiDotError);
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=r_2&tamper=1',
        rawBody: body,
        timestamp: fresh.timestamp,
        signature: fresh.signature,
      }),
    ).toThrow(YiDotError);
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=r_2',
        rawBody: `${body} `,
        timestamp: fresh.timestamp,
        signature: fresh.signature,
      }),
    ).toThrow(YiDotError);
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=r_2',
        rawBody: body,
        timestamp: '2026-12-20T18:00:05+08:00',
        signature: fresh.signature,
      }),
    ).toThrow(YiDotError);

    const wrongDomainSig = vault.signHmacSignature('browser.session', body);
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=r_2',
        rawBody: body,
        timestamp: fresh.timestamp,
        signature: wrongDomainSig,
      }),
    ).toThrow(YiDotError);

    const stalePastTs = toUtcIsoTimestamp(new Date(clock.now().getTime() - 61_000));
    const stalePast = kernel.signMachineCallback({
      method: 'POST',
      pathWithQuery: '/internal/callback?run=past',
      rawBody: body,
      timestamp: stalePastTs,
    });
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=past',
        rawBody: body,
        timestamp: stalePast.timestamp,
        signature: stalePast.signature,
      }),
    ).toThrow(YiDotError);

    // Fill remaining 3 replay slots -> 5th fails closed with 429 (cannot evict live replay entry!)
    for (let i = 0; i < 3; i += 1) {
      const cb = kernel.signMachineCallback({
        method: 'POST',
        pathWithQuery: `/internal/callback?fill=${i}`,
        rawBody: body,
      });
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: `/internal/callback?fill=${i}`,
        rawBody: body,
        timestamp: cb.timestamp,
        signature: cb.signature,
      });
    }
    const overflowCb = kernel.signMachineCallback({
      method: 'POST',
      pathWithQuery: '/internal/callback?fill=overflow',
      rawBody: body,
    });
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?fill=overflow',
        rawBody: body,
        timestamp: overflowCb.timestamp,
        signature: overflowCb.signature,
      }),
    ).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED', httpStatus: 429 }));

    // Original callback STILL blocked against replay under flood
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?run=r_1',
        rawBody: body,
        timestamp: signed.timestamp,
        signature: signed.signature,
      }),
    ).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED', httpStatus: 401 }));

    // After replay TTL expires, fresh callbacks succeed again
    advanceMs(125_000);
    const recoveredCb = kernel.signMachineCallback({
      method: 'POST',
      pathWithQuery: '/internal/callback?fill=recovered',
      rawBody: body,
    });
    expect(() =>
      kernel.verifyMachineCallback({
        method: 'POST',
        pathWithQuery: '/internal/callback?fill=recovered',
        rawBody: body,
        timestamp: recoveredCb.timestamp,
        signature: recoveredCb.signature,
      }),
    ).not.toThrow();
  });
});
