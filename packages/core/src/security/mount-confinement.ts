import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { YiDotError, toUtcIsoTimestamp, type Sha256Hex } from '@yidot/protocol';
import { computeSha256Hex } from './crypto-primitives.js';
import {
  MOUNT_PLAN_WITNESS_CAP,
  SYSTEM_CLOCK,
  type Clock,
  type VerifiedMountPlan,
  type VerifiedMountSpec,
} from './types.js';

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const HOST_PATH_FORBIDDEN_CHAR_REGEX = /[\u0000-\u001f\u007f,"';`$|&<>]/;
const WIN_DRIVE_PREFIX_REGEX = /^[A-Za-z]:[\\/]/;
const CONTAINER_SEGMENT_REGEX = /^[A-Za-z0-9._-]+$/;
const CONTAINER_MOUNT_PREFIX = '/workspace/extra';

const DEFAULT_SENSITIVE_SEGMENTS = new Set<string>([
  '.ssh', '.gnupg', '.gpg', '.aws', '.azure', '.kube', '.docker',
  '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.gitconfig', '.env',
  'docker.sock', 'containerd.sock', 'podman.sock',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'authorized_keys',
  'credentials.json', 'secrets.json', 'mount-allowlist.json', 'master.key',
]);

const DEFAULT_SENSITIVE_EXTENSIONS = new Set<string>([
  '.pem', '.key', '.p12', '.pfx', '.jks',
]);

const AllowlistRootSchema = z
  .object({
    path: z.string().min(1).max(4096),
    allowReadWrite: z.boolean().default(false),
    description: z.string().max(256).optional(),
  })
  .strict();

const MountAllowlistConfigSchema = z
  .object({
    version: z.literal(1).optional(),
    allowedRoots: z.array(AllowlistRootSchema),
    blockedPatterns: z.array(z.string().min(1).max(256)).default([]),
    nonHomeReadOnly: z.boolean().default(true),
  })
  .strict();

export const RawContainerMountSchema = z
  .object({
    hostPath: z.string().min(1).max(4096),
    containerPath: z.string().min(1).max(512),
    readonly: z.boolean().optional(),
  })
  .strict();
export type RawContainerMount = z.infer<typeof RawContainerMountSchema>;

export interface MountConfinementPolicyOptions {
  readonly allowlistPath: string;
  readonly dataDir?: string;
  readonly clock?: Clock;
  readonly extraBlockedPatterns?: readonly string[];
}

interface CanonicalAllowedRoot {
  readonly canonicalPath: string;
  readonly comparablePath: string;
  readonly allowReadWrite: boolean;
}

interface LoadedAllowlist {
  readonly digest: Sha256Hex;
  readonly roots: readonly CanonicalAllowedRoot[];
  readonly blockedPatterns: readonly string[];
  readonly nonHomeReadOnly: boolean;
}

function stripExtendedWinPrefix(p: string): string {
  if (process.platform === 'win32' && p.startsWith('\\\\?\\')) {
    return p.slice(4);
  }
  return p;
}

function hasForbiddenHostPathSyntax(rawPath: string): boolean {
  if (rawPath.length === 0 || HOST_PATH_FORBIDDEN_CHAR_REGEX.test(rawPath)) return true;
  const colonIdx = rawPath.indexOf(':');
  if (colonIdx !== -1) {
    if (process.platform !== 'win32' || colonIdx !== 1 || !WIN_DRIVE_PREFIX_REGEX.test(rawPath)) {
      return true;
    }
    if (rawPath.indexOf(':', colonIdx + 1) !== -1) return true;
  }
  return false;
}

function toComparablePath(canonicalPath: string): string {
  const cleaned = stripExtendedWinPrefix(canonicalPath).replaceAll('\\', '/');
  const trimmed =
    cleaned.length > 1 && cleaned.endsWith('/') && !/^[A-Za-z]:\/$/.test(cleaned)
      ? cleaned.slice(0, -1)
      : cleaned;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrDescendant(candidateComparable: string, rootComparable: string): boolean {
  if (candidateComparable === rootComparable) return true;
  const prefix = rootComparable.endsWith('/') ? rootComparable : `${rootComparable}/`;
  return candidateComparable.startsWith(prefix);
}

function extractPathSegments(canonicalPath: string): string[] {
  const normalized = stripExtendedWinPrefix(canonicalPath).replaceAll('\\', '/');
  return normalized.split('/').filter((seg) => seg.length > 0);
}

function resolveRealPathOrNull(targetPath: string): string | null {
  try {
    return stripExtendedWinPrefix(fs.realpathSync.native(targetPath));
  } catch {
    return null;
  }
}

function isBlockedByPattern(
  canonicalPath: string,
  comparablePath: string,
  extraPatterns: readonly string[],
): boolean {
  const segments = extractPathSegments(canonicalPath);
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (DEFAULT_SENSITIVE_SEGMENTS.has(lower) || lower.startsWith('.env.')) {
      return true;
    }
    const ext = path.extname(lower);
    if (ext.length > 0 && DEFAULT_SENSITIVE_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  if (comparablePath === '/etc/shadow' || comparablePath === '/etc/passwd') {
    return true;
  }
  for (const rawPattern of extraPatterns) {
    const pattern = rawPattern.trim().replaceAll('\\', '/').toLowerCase();
    if (pattern.length === 0) continue;
    if (pattern.includes('/')) {
      const normalizedPattern = pattern.startsWith('/') ? pattern : `/${pattern}`;
      if (comparablePath.endsWith(normalizedPattern) || comparablePath.includes(`${normalizedPattern}/`)) {
        return true;
      }
    } else if (segments.some((seg) => seg.toLowerCase() === pattern)) {
      return true;
    }
  }
  return false;
}

function normalizeContainerTarget(rawContainerPath: string): string {
  if (
    rawContainerPath.length === 0 ||
    CONTROL_CHAR_REGEX.test(rawContainerPath) ||
    rawContainerPath.includes('\\') ||
    rawContainerPath.includes(',') ||
    rawContainerPath.includes(':') ||
    rawContainerPath.includes('=') ||
    rawContainerPath.startsWith('/') ||
    rawContainerPath.endsWith('/')
  ) {
    throw new YiDotError('MOUNT_POLICY_DENIED', 'Invalid container mount target path', 403);
  }
  const segments = rawContainerPath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || !CONTAINER_SEGMENT_REGEX.test(seg)) {
      throw new YiDotError('MOUNT_POLICY_DENIED', 'Invalid segment in container mount target path', 403);
    }
  }
  return `${CONTAINER_MOUNT_PREFIX}/${segments.join('/')}`;
}

/** Proof-carrying Docker `--mount` formatter accepting only L6-verified mount plans. */
export function formatDockerMountArgs(plan: VerifiedMountPlan): readonly string[] {
  const args: string[] = [];
  for (const mount of plan.mounts) {
    const roSuffix = mount.readonly ? ',readonly' : '';
    args.push('--mount', `type=bind,source=${mount.realHostPath},target=${mount.containerTargetPath}${roSuffix}`);
  }
  return args;
}

export class MountConfinementPolicy {
  private readonly allowlistPath: string;
  private readonly dataDir: string | undefined;
  private readonly clock: Clock;
  private readonly extraBlockedPatterns: readonly string[];

  constructor(options: MountConfinementPolicyOptions) {
    this.allowlistPath = path.resolve(options.allowlistPath);
    this.dataDir = options.dataDir !== undefined ? path.resolve(options.dataDir) : undefined;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.extraBlockedPatterns = [...(options.extraBlockedPatterns ?? [])];
  }

  resolveContainerMounts(
    rawMounts: readonly unknown[],
    options: { readonly isHomeWorkspace: boolean },
  ): VerifiedMountPlan {
    const loaded = this.loadAllowlistFailClosed();
    const resolvedSpecs: VerifiedMountSpec[] = [];
    const seenTargets: string[] = [];

    for (const rawItem of rawMounts) {
      const parsedMount = RawContainerMountSchema.safeParse(rawItem);
      if (!parsedMount.success) {
        throw new YiDotError('MOUNT_POLICY_DENIED', 'Malformed container mount specification', 403);
      }
      const mount = parsedMount.data;
      const matched = this.verifyHostPath(mount.hostPath, loaded);
      if (matched === null) {
        throw new YiDotError('MOUNT_POLICY_DENIED', 'Host mount path denied by confinement policy', 403);
      }
      const containerTargetPath = normalizeContainerTarget(mount.containerPath);
      for (const existing of seenTargets) {
        if (
          existing === containerTargetPath ||
          existing.startsWith(`${containerTargetPath}/`) ||
          containerTargetPath.startsWith(`${existing}/`)
        ) {
          throw new YiDotError(
            'MOUNT_POLICY_DENIED',
            'Overlapping or duplicate container mount targets are forbidden',
            403,
          );
        }
      }
      seenTargets.push(containerTargetPath);

      const forceReadOnly =
        (!options.isHomeWorkspace && loaded.nonHomeReadOnly) ||
        !options.isHomeWorkspace ||
        !matched.root.allowReadWrite;
      const effectiveReadOnly = forceReadOnly ? true : (mount.readonly ?? true);

      resolvedSpecs.push(
        Object.freeze({
          realHostPath: matched.realHostPath,
          containerTargetPath,
          readonly: effectiveReadOnly,
        }),
      );
    }

    return Object.freeze<VerifiedMountPlan>({
      [MOUNT_PLAN_WITNESS_CAP]: true,
      mounts: Object.freeze(resolvedSpecs),
      allowlistDigest: loaded.digest,
      validatedAt: toUtcIsoTimestamp(this.clock.now()),
    });
  }

  canBrowseHostPath(candidatePath: string): boolean {
    if (typeof candidatePath !== 'string' || candidatePath.length === 0) {
      return false;
    }
    let loaded: LoadedAllowlist;
    try {
      loaded = this.loadAllowlistFailClosed();
    } catch {
      return false;
    }
    return this.verifyHostPath(candidatePath, loaded) !== null;
  }

  private loadAllowlistFailClosed(): LoadedAllowlist {
    let rawBytes: Buffer;
    try {
      rawBytes = fs.readFileSync(this.allowlistPath);
    } catch {
      throw new YiDotError('MOUNT_POLICY_DENIED', 'Mount allowlist configuration is missing or unreadable', 403);
    }
    const digest = computeSha256Hex(rawBytes);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      throw new YiDotError('MOUNT_POLICY_DENIED', 'Mount allowlist configuration is invalid JSON', 403);
    }
    const validated = MountAllowlistConfigSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new YiDotError('MOUNT_POLICY_DENIED', 'Mount allowlist configuration failed schema validation', 403);
    }

    const dedupedRoots = new Map<string, CanonicalAllowedRoot>();
    for (const root of validated.data.allowedRoots) {
      if (hasForbiddenHostPathSyntax(root.path) || !path.isAbsolute(root.path)) {
        throw new YiDotError('MOUNT_POLICY_DENIED', 'Mount allowlist contains an invalid root path', 403);
      }
      const canonical = resolveRealPathOrNull(root.path);
      if (canonical === null) continue;
      const comparable = toComparablePath(canonical);
      const existing = dedupedRoots.get(comparable);
      dedupedRoots.set(comparable, {
        canonicalPath: existing?.canonicalPath ?? canonical,
        comparablePath: comparable,
        allowReadWrite: existing === undefined ? root.allowReadWrite : existing.allowReadWrite && root.allowReadWrite,
      });
    }

    return {
      digest,
      roots: [...dedupedRoots.values()],
      blockedPatterns: [...validated.data.blockedPatterns, ...this.extraBlockedPatterns],
      nonHomeReadOnly: validated.data.nonHomeReadOnly,
    };
  }

  private verifyHostPath(
    rawHostPath: string,
    loaded: LoadedAllowlist,
  ): { readonly realHostPath: string; readonly root: CanonicalAllowedRoot } | null {
    if (hasForbiddenHostPathSyntax(rawHostPath) || !path.isAbsolute(rawHostPath)) {
      return null;
    }
    if (isBlockedByPattern(rawHostPath, toComparablePath(rawHostPath), loaded.blockedPatterns)) {
      return null;
    }
    const realHostPath = resolveRealPathOrNull(rawHostPath);
    if (realHostPath === null || hasForbiddenHostPathSyntax(realHostPath)) {
      return null;
    }
    const comparableCandidate = toComparablePath(realHostPath);

    if (this.dataDir !== undefined) {
      const realDataDir = resolveRealPathOrNull(this.dataDir) ?? this.dataDir;
      const comparableDataDir = toComparablePath(realDataDir);
      if (
        isSameOrDescendant(comparableCandidate, comparableDataDir) ||
        isSameOrDescendant(comparableDataDir, comparableCandidate)
      ) {
        return null;
      }
    }

    if (isBlockedByPattern(realHostPath, comparableCandidate, loaded.blockedPatterns)) {
      return null;
    }

    let bestRoot: CanonicalAllowedRoot | null = null;
    for (const root of loaded.roots) {
      if (!isSameOrDescendant(comparableCandidate, root.comparablePath)) {
        continue;
      }
      if (bestRoot === null || root.comparablePath.length > bestRoot.comparablePath.length) {
        bestRoot = root;
      }
    }
    return bestRoot === null ? null : { realHostPath, root: bestRoot };
  }
}
