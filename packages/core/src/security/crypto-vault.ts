import crypto from 'node:crypto';
import { z } from 'zod';
import { Sha256HexSchema, YiDotError, type Sha256Hex } from '@yidot/protocol';
import {
  AES_256_KEY_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  HEX_64_REGEX,
  HMAC_SHA256_BYTES,
  KEY_ID_REGEX,
  MAX_SECRET_PLAINTEXT_BYTES,
  TokenEnvelopeSchema,
  buildInjectiveAad,
  computeDomainHmac,
  decodeStrictBase64Url,
  deriveKeyRingSlot,
  loadOrCreateMasterKeyFile,
  type KeyRingSlot,
} from './crypto-primitives.js';
import {
  SYSTEM_CLOCK,
  SealedEnvelopeSchema,
  TokenPurposeSchema,
  type Clock,
  type SealedEnvelope,
  type SecretAadContext,
  type TokenPurpose,
} from './types.js';

const DEFAULT_MAX_SEALS_PER_KEY = 0xffff_ffff;

export interface SecretsVaultKeyEntry {
  readonly keyId: string;
  readonly key: Uint8Array;
}

export interface SecretsVaultOptions {
  readonly activeKeyId: string;
  readonly keys: readonly SecretsVaultKeyEntry[];
  readonly clock?: Clock;
  readonly maxSealsPerKey?: number;
  /** When true, adopts caller key buffers directly and zeroes them on close(). */
  readonly adoptKeyBuffers?: boolean;
}

const invalidTokenError = (): YiDotError =>
  new YiDotError('UNAUTHORIZED', 'Invalid or expired token', 401);

export class SecretsVault {
  private readonly activeKeyId: string;
  private readonly clock: Clock;
  private readonly maxSealsPerKey: number;
  private readonly ring = new Map<string, KeyRingSlot>();
  private readonly trackedBuffers: Buffer[] = [];
  private closed = false;

  constructor(options: SecretsVaultOptions) {
    if (!KEY_ID_REGEX.test(options.activeKeyId)) {
      throw new YiDotError('VALIDATION_FAILED', 'Invalid activeKeyId format', 400);
    }
    if (options.keys.length === 0) {
      throw new YiDotError('VALIDATION_FAILED', 'SecretsVault requires at least one key', 400);
    }
    this.activeKeyId = options.activeKeyId;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.maxSealsPerKey = options.maxSealsPerKey ?? DEFAULT_MAX_SEALS_PER_KEY;

    for (const entry of options.keys) {
      if (!KEY_ID_REGEX.test(entry.keyId) || this.ring.has(entry.keyId)) {
        this.close();
        throw new YiDotError('VALIDATION_FAILED', `Invalid or duplicate keyId '${entry.keyId}'`, 400);
      }
      try {
        const { slot, trackedBuffers } = deriveKeyRingSlot(
          entry.keyId,
          entry.key,
          options.adoptKeyBuffers === true,
        );
        this.trackedBuffers.push(...trackedBuffers);
        this.ring.set(entry.keyId, slot);
      } catch (err) {
        this.close();
        throw err;
      }
    }

    if (!this.ring.has(this.activeKeyId)) {
      this.close();
      throw new YiDotError('VALIDATION_FAILED', `activeKeyId '${this.activeKeyId}' not present in keys`, 400);
    }
  }

  static fromMasterKey(
    key: Uint8Array,
    options?: {
      readonly keyId?: string;
      readonly clock?: Clock;
      readonly maxSealsPerKey?: number;
      readonly adoptKeyBuffers?: boolean;
    },
  ): SecretsVault {
    const keyId = options?.keyId ?? 'k1';
    return new SecretsVault({
      activeKeyId: keyId,
      keys: [{ keyId, key }],
      ...(options?.clock !== undefined ? { clock: options.clock } : {}),
      ...(options?.maxSealsPerKey !== undefined ? { maxSealsPerKey: options.maxSealsPerKey } : {}),
      ...(options?.adoptKeyBuffers !== undefined ? { adoptKeyBuffers: options.adoptKeyBuffers } : {}),
    });
  }

  static generateEphemeral(options?: { readonly keyId?: string; readonly clock?: Clock }): SecretsVault {
    return SecretsVault.fromMasterKey(crypto.randomBytes(AES_256_KEY_BYTES), {
      ...(options?.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options?.clock !== undefined ? { clock: options.clock } : {}),
      adoptKeyBuffers: true,
    });
  }

  static loadOrCreateKeyFile(
    filePath: string,
    options?: { readonly keyId?: string; readonly clock?: Clock },
  ): SecretsVault {
    const rawKey = loadOrCreateMasterKeyFile(filePath);
    return SecretsVault.fromMasterKey(rawKey, {
      ...(options?.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options?.clock !== undefined ? { clock: options.clock } : {}),
      adoptKeyBuffers: true,
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  hasZeroizedBuffers(): boolean {
    return this.closed && this.trackedBuffers.every((buf) => buf.every((b) => b === 0));
  }

  seal(aad: SecretAadContext, value: unknown): SealedEnvelope {
    this.assertOpen();
    const slot = this.getSlot(this.activeKeyId);
    if (slot.sealCount >= this.maxSealsPerKey) {
      throw new YiDotError('INTERNAL_ERROR', 'Active encryption key exceeded safe nonce budget', 500);
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new YiDotError('VALIDATION_FAILED', 'Cannot seal undefined secret payload', 400);
    }
    const plaintext = Buffer.from(serialized, 'utf8');
    if (plaintext.byteLength > MAX_SECRET_PLAINTEXT_BYTES) {
      plaintext.fill(0);
      throw new YiDotError(
        'VALIDATION_FAILED',
        `Secret plaintext exceeds ${MAX_SECRET_PLAINTEXT_BYTES} bytes limit`,
        400,
      );
    }
    const aadBuf = buildInjectiveAad(slot.keyId, aad);
    const iv = crypto.randomBytes(AES_GCM_IV_BYTES);
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', slot.aeadKey, iv, {
        authTagLength: AES_GCM_TAG_BYTES,
      });
      cipher.setAAD(aadBuf);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      slot.sealCount += 1;
      return SealedEnvelopeSchema.parse(
        `v1:${slot.keyId}:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`,
      );
    } finally {
      plaintext.fill(0);
    }
  }

  open<T>(aad: SecretAadContext, envelope: SealedEnvelope, schema: z.ZodType<T>): T {
    this.assertOpen();
    const parsedEnvelope = SealedEnvelopeSchema.safeParse(envelope);
    if (!parsedEnvelope.success) {
      throw new YiDotError('UNAUTHORIZED', 'Malformed sealed envelope', 401);
    }
    const parts = parsedEnvelope.data.split(':');
    const [version, keyId, ivB64, tagB64, ctB64] = parts;
    if (
      parts.length !== 5 ||
      version !== 'v1' ||
      keyId === undefined ||
      ivB64 === undefined ||
      tagB64 === undefined ||
      ctB64 === undefined
    ) {
      throw new YiDotError('UNAUTHORIZED', 'Malformed sealed envelope', 401);
    }
    const slot = this.ring.get(keyId);
    if (slot === undefined) {
      throw new YiDotError('UNAUTHORIZED', 'Failed to decrypt sealed envelope', 401);
    }
    const iv = decodeStrictBase64Url(ivB64);
    const tag = decodeStrictBase64Url(tagB64);
    const ciphertext = decodeStrictBase64Url(ctB64);
    if (
      iv === null ||
      tag === null ||
      ciphertext === null ||
      iv.byteLength !== AES_GCM_IV_BYTES ||
      tag.byteLength !== AES_GCM_TAG_BYTES ||
      ciphertext.byteLength > MAX_SECRET_PLAINTEXT_BYTES
    ) {
      throw new YiDotError('UNAUTHORIZED', 'Failed to decrypt sealed envelope', 401);
    }
    const aadBuf = buildInjectiveAad(keyId, aad);
    let plaintext: Buffer;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', slot.aeadKey, iv, {
        authTagLength: AES_GCM_TAG_BYTES,
      });
      decipher.setAAD(aadBuf);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new YiDotError('UNAUTHORIZED', 'Failed to decrypt sealed envelope', 401);
    }
    let decodedJson: unknown;
    try {
      decodedJson = JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw new YiDotError('VALIDATION_FAILED', 'Decrypted payload is not valid JSON', 400);
    } finally {
      plaintext.fill(0);
    }
    const validated = schema.safeParse(decodedJson);
    if (!validated.success) {
      throw new YiDotError('VALIDATION_FAILED', 'Decrypted payload failed schema validation', 400);
    }
    return validated.data;
  }

  /** Versioned verify-before-parse token format: `v1.<keyId>.<bodyB64u>.<macB64u>`. */
  signToken(purpose: TokenPurpose, payload: Record<string, unknown>, ttlMs: number): string {
    this.assertOpen();
    const parsedPurpose = TokenPurposeSchema.parse(purpose);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new YiDotError('VALIDATION_FAILED', 'Token ttlMs must be a positive finite number', 400);
    }
    const slot = this.getSlot(this.activeKeyId);
    const nowMs = this.clock.now().getTime();
    const encodedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        kid: slot.keyId,
        pur: parsedPurpose,
        iat: nowMs,
        exp: Math.floor(nowMs + ttlMs),
        data: payload,
      }),
      'utf8',
    ).toString('base64url');
    const signingInput = `v1:${parsedPurpose}:${slot.keyId}:${encodedPayload}`;
    const signature = crypto
      .createHmac('sha256', this.hmacKeyFor(slot, parsedPurpose))
      .update(signingInput, 'utf8')
      .digest('base64url');
    return `v1.${slot.keyId}.${encodedPayload}.${signature}`;
  }

  verifyToken<T>(purpose: TokenPurpose, token: string, schema: z.ZodType<T>): T {
    this.assertOpen();
    const parsedPurpose = TokenPurposeSchema.parse(purpose);
    const parts = token.split('.');
    const [version, keyId, encodedPayload, providedSig] = parts;
    if (
      parts.length !== 4 ||
      version !== 'v1' ||
      keyId === undefined ||
      encodedPayload === undefined ||
      providedSig === undefined ||
      !KEY_ID_REGEX.test(keyId)
    ) {
      throw invalidTokenError();
    }
    const slot = this.ring.get(keyId);
    if (slot === undefined) throw invalidTokenError();

    const providedSigBuf = decodeStrictBase64Url(providedSig);
    if (providedSigBuf === null || providedSigBuf.byteLength !== HMAC_SHA256_BYTES) {
      throw invalidTokenError();
    }
    const expectedSigBuf = crypto
      .createHmac('sha256', this.hmacKeyFor(slot, parsedPurpose))
      .update(`v1:${parsedPurpose}:${keyId}:${encodedPayload}`, 'utf8')
      .digest();
    if (!crypto.timingSafeEqual(expectedSigBuf, providedSigBuf)) {
      throw invalidTokenError();
    }

    const payloadBuf = decodeStrictBase64Url(encodedPayload);
    if (payloadBuf === null) throw invalidTokenError();
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(payloadBuf.toString('utf8'));
    } catch {
      throw invalidTokenError();
    }
    const outer = TokenEnvelopeSchema.safeParse(parsedRaw);
    if (
      !outer.success ||
      outer.data.kid !== keyId ||
      outer.data.pur !== parsedPurpose ||
      outer.data.exp <= outer.data.iat ||
      this.clock.now().getTime() >= outer.data.exp
    ) {
      throw invalidTokenError();
    }
    const validated = schema.safeParse(outer.data.data);
    if (!validated.success) throw invalidTokenError();
    return validated.data;
  }

  signHmacSignature(purpose: TokenPurpose, payloadBytes: Uint8Array | string, keyId?: string): Sha256Hex {
    this.assertOpen();
    const parsedPurpose = TokenPurposeSchema.parse(purpose);
    const slot = this.getSlot(keyId ?? this.activeKeyId);
    return Sha256HexSchema.parse(
      computeDomainHmac(this.hmacKeyFor(slot, parsedPurpose), parsedPurpose, payloadBytes).toString('hex'),
    );
  }

  verifyHmacSignature(
    purpose: TokenPurpose,
    payloadBytes: Uint8Array | string,
    signatureHex: string,
    keyId?: string,
  ): boolean {
    this.assertOpen();
    const parsedPurpose = TokenPurposeSchema.parse(purpose);
    if (!HEX_64_REGEX.test(signatureHex)) return false;
    const providedBuf = Buffer.from(signatureHex, 'hex');
    const slots =
      keyId !== undefined
        ? (() => {
            const s = this.ring.get(keyId);
            return s === undefined ? [] : [s];
          })()
        : [...this.ring.values()];
    let matched = false;
    for (const slot of slots) {
      const expectedBuf = computeDomainHmac(this.hmacKeyFor(slot, parsedPurpose), parsedPurpose, payloadBytes);
      if (crypto.timingSafeEqual(expectedBuf, providedBuf)) {
        matched = true;
      }
    }
    return matched;
  }

  close(): void {
    if (this.closed) return;
    for (const buf of this.trackedBuffers) {
      buf.fill(0);
    }
    this.ring.clear();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new YiDotError('INTERNAL_ERROR', 'SecretsVault is closed', 500);
    }
  }

  private getSlot(keyId: string): KeyRingSlot {
    const slot = this.ring.get(keyId);
    if (slot === undefined) {
      throw new YiDotError('UNAUTHORIZED', 'Unknown key identifier', 401);
    }
    return slot;
  }

  private hmacKeyFor(slot: KeyRingSlot, purpose: TokenPurpose): Buffer {
    switch (purpose) {
      case 'browser.session':
        return slot.browserSessionKey;
      case 'machine.callback':
        return slot.machineCallbackKey;
    }
  }
}
