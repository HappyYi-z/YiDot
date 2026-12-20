import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Sha256HexSchema, YiDotError, type Sha256Hex } from '@yidot/protocol';
import {
  SecretPurposeSchema,
  TokenPurposeSchema,
  type SecretAadContext,
  type TokenPurpose,
} from './types.js';

export const MAX_SECRET_PLAINTEXT_BYTES = 256 * 1024;
export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const AES_256_KEY_BYTES = 32;
export const HMAC_SHA256_BYTES = 32;
export const KEY_ID_REGEX = /^[A-Za-z0-9_-]{1,32}$/;
export const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
export const HEX_64_REGEX = /^[0-9a-f]{64}$/;
const HKDF_SALT = Buffer.from('yidot-secrets-vault-v1', 'utf8');

export function computeSha256Hex(input: string | Uint8Array): Sha256Hex {
  return Sha256HexSchema.parse(crypto.createHash('sha256').update(input).digest('hex'));
}

function serializeCanonical(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (typeof value !== 'object') {
    throw new YiDotError(
      'VALIDATION_FAILED',
      `Value of type '${typeof value}' is not JSON-serializable`,
      400,
    );
  }
  if (seen.has(value)) {
    throw new YiDotError('VALIDATION_FAILED', 'Circular structure is not JSON-serializable', 400);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) =>
        item === undefined || typeof item === 'function' || typeof item === 'symbol'
          ? 'null'
          : serializeCanonical(item, seen),
      );
      return `[${items.join(',')}]`;
    }
    if (value instanceof Date) {
      return JSON.stringify(value.toISOString());
    }
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs = entries.map(([k, v]) => `${JSON.stringify(k)}:${serializeCanonical(v, seen)}`);
    return `{${pairs.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new WeakSet<object>());
}

export function deriveVaultSubkey(masterKey: Buffer, info: string): Buffer {
  const derived = crypto.hkdfSync(
    'sha256',
    masterKey,
    HKDF_SALT,
    Buffer.from(info, 'utf8'),
    AES_256_KEY_BYTES,
  );
  return Buffer.from(derived);
}

export function computeDomainHmac(
  key: Buffer,
  purpose: TokenPurpose,
  payloadBytes: Uint8Array | string,
): Buffer {
  const hmac = crypto.createHmac('sha256', key);
  hmac.update(`v1:${purpose}:`, 'utf8');
  if (typeof payloadBytes === 'string') hmac.update(payloadBytes, 'utf8');
  else hmac.update(payloadBytes);
  return hmac.digest();
}

export function buildInjectiveAad(keyId: string, aad: SecretAadContext): Buffer {
  const parsedPurpose = SecretPurposeSchema.safeParse(aad.purpose);
  if (!parsedPurpose.success || aad.ownerUserId.length === 0 || aad.recordId.length === 0) {
    throw new YiDotError('VALIDATION_FAILED', 'Invalid AAD context for sealed secret', 400);
  }
  return Buffer.from(
    JSON.stringify(['v1', keyId, aad.ownerUserId, aad.recordId, parsedPurpose.data]),
    'utf8',
  );
}

export function decodeStrictBase64Url(encoded: string): Buffer | null {
  if (encoded.length === 0) return Buffer.alloc(0);
  if (!BASE64URL_REGEX.test(encoded)) return null;
  const decoded = Buffer.from(encoded, 'base64url');
  return decoded.toString('base64url') === encoded ? decoded : null;
}

function readKeyFileBytes(resolvedPath: string): Buffer {
  const raw = fs.readFileSync(resolvedPath);
  if (raw.byteLength === AES_256_KEY_BYTES) {
    return raw;
  }
  const text = raw.toString('utf8').trim();
  raw.fill(0);
  if (HEX_64_REGEX.test(text)) {
    return Buffer.from(text, 'hex');
  }
  throw new YiDotError(
    'VALIDATION_FAILED',
    'Master key file must contain 32 raw bytes or 64 hex chars',
    400,
  );
}

export const TokenEnvelopeSchema = z
  .object({
    v: z.literal(1),
    kid: z.string().regex(KEY_ID_REGEX),
    pur: TokenPurposeSchema,
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
    data: z.unknown(),
  })
  .strict();

export interface KeyRingSlot {
  readonly keyId: string;
  readonly aeadKey: Buffer;
  readonly browserSessionKey: Buffer;
  readonly machineCallbackKey: Buffer;
  sealCount: number;
}

export function deriveKeyRingSlot(
  keyId: string,
  rawKey: Uint8Array,
  adopt: boolean,
): { readonly slot: KeyRingSlot; readonly trackedBuffers: readonly Buffer[] } {
  if (rawKey.byteLength !== AES_256_KEY_BYTES) {
    throw new YiDotError('VALIDATION_FAILED', 'Master key must be exactly 32 bytes', 400);
  }
  if (rawKey.every((b) => b === 0)) {
    throw new YiDotError('VALIDATION_FAILED', 'Master key must not be all zeros', 400);
  }
  const masterBuf = adopt
    ? Buffer.from(rawKey.buffer, rawKey.byteOffset, rawKey.byteLength)
    : Buffer.from(rawKey);
  let aeadKey: Buffer;
  let browserSessionKey: Buffer;
  let machineCallbackKey: Buffer;
  try {
    aeadKey = deriveVaultSubkey(masterBuf, `yidot:v1:aead:${keyId}`);
    browserSessionKey = deriveVaultSubkey(masterBuf, `yidot:v1:hmac:browser.session:${keyId}`);
    machineCallbackKey = deriveVaultSubkey(masterBuf, `yidot:v1:hmac:machine.callback:${keyId}`);
  } finally {
    if (!adopt) masterBuf.fill(0);
  }
  const trackedBuffers = adopt
    ? [masterBuf, aeadKey, browserSessionKey, machineCallbackKey]
    : [aeadKey, browserSessionKey, machineCallbackKey];
  return {
    slot: { keyId, aeadKey, browserSessionKey, machineCallbackKey, sealCount: 0 },
    trackedBuffers,
  };
}

export function loadOrCreateMasterKeyFile(filePath: string): Buffer {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(resolved)) {
    const generated = crypto.randomBytes(AES_256_KEY_BYTES);
    try {
      fs.writeFileSync(resolved, generated.toString('hex'), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      return generated;
    } catch (err) {
      generated.fill(0);
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
        return readKeyFileBytes(resolved);
      }
      throw err;
    }
  }
  return readKeyFileBytes(resolved);
}
