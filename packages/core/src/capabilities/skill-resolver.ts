import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { YiDotError, type Sha256Hex } from '@yidot/protocol';
import { canonicalJson, computeSha256Hex } from '../security/index.js';
import {
  SKILL_LAYER_PRECEDENCE,
  type SkillEntry,
  type SkillLayerRoot,
  type SkillLayerSource,
  type SkillManifest,
  type SkillSelectionPolicy,
} from './types.js';

export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 4 * 1024 * 1024;
const MANIFEST_MARKER_FILE = '.yidot-skill-hash';

export interface SkillHashResult {
  readonly hash: Sha256Hex;
  readonly fileCount: number;
  readonly totalBytes: number;
}

interface ScannedEntry {
  readonly relPosix: string;
  readonly kind: 'file' | 'symlink';
  readonly absPath: string;
}

function collectSkillEntries(
  rootDir: string,
  currentDir: string,
  out: ScannedEntry[],
  state: { files: number; bytes: number },
): void {
  const entries = fs.readdirSync(currentDir, 'utf8').sort();
  for (const name of entries) {
    const absPath = path.join(currentDir, name);
    const stat = fs.lstatSync(absPath);
    const relPosix = path.relative(rootDir, absPath).split(path.sep).join('/');

    if (stat.isSymbolicLink()) {
      state.files += 1;
      if (state.files > MAX_SKILL_FILES) {
        throw new YiDotError('VALIDATION_FAILED', `Skill exceeds max file count (${MAX_SKILL_FILES})`, 400);
      }
      out.push({ relPosix, kind: 'symlink', absPath });
      continue;
    }
    if (stat.isDirectory()) {
      collectSkillEntries(rootDir, absPath, out, state);
      continue;
    }
    if (stat.isFile()) {
      state.files += 1;
      state.bytes += stat.size;
      if (state.files > MAX_SKILL_FILES) {
        throw new YiDotError('VALIDATION_FAILED', `Skill exceeds max file count (${MAX_SKILL_FILES})`, 400);
      }
      if (state.bytes > MAX_SKILL_BYTES) {
        throw new YiDotError('VALIDATION_FAILED', `Skill exceeds max total bytes (${MAX_SKILL_BYTES})`, 400);
      }
      out.push({ relPosix, kind: 'file', absPath });
    }
  }
}

/**
 * Computes a deterministic recursive SHA-256 content hash for a skill directory (INV-L2-05).
 * Never follows symlinks (hashes only the literal link target string).
 */
export function hashSkillDirectory(skillDir: string): SkillHashResult {
  const resolved = path.resolve(skillDir);
  const rootStat = fs.lstatSync(resolved);
  if (!rootStat.isDirectory()) {
    throw new YiDotError('VALIDATION_FAILED', `Skill path is not a directory: ${resolved}`, 400);
  }
  const entries: ScannedEntry[] = [];
  const state = { files: 0, bytes: 0 };
  collectSkillEntries(resolved, resolved, entries, state);
  entries.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));

  const hasher = crypto.createHash('sha256');
  for (const entry of entries) {
    hasher.update(`${entry.kind}:${entry.relPosix}\0`);
    if (entry.kind === 'symlink') {
      hasher.update(fs.readlinkSync(entry.absPath));
      hasher.update('\0');
    } else {
      const content = fs.readFileSync(entry.absPath);
      hasher.update(`${content.byteLength}\0`);
      hasher.update(content);
      hasher.update('\0');
    }
  }

  return {
    hash: computeSha256Hex(hasher.digest('hex')),
    fileCount: state.files,
    totalBytes: state.bytes,
  };
}

function listCandidateSkillIds(root: SkillLayerRoot): string[] {
  if (!fs.existsSync(root.rootDir)) return [];
  const entries = fs.readdirSync(root.rootDir).sort();
  const ids: string[] = [];
  for (const name of entries) {
    if (root.disabledIds?.has(name) === true) continue;
    const full = path.join(root.rootDir, name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) {
      ids.push(name);
    }
  }
  return ids;
}

function layerAllows(
  source: SkillLayerSource,
  skillId: string,
  managedPolicy: SkillSelectionPolicy,
  hostPolicy: SkillSelectionPolicy,
): boolean {
  const policy =
    source === 'managed' ? managedPolicy : source === 'host' ? hostPolicy : { mode: 'inherit' as const };
  switch (policy.mode) {
    case 'inherit':
      return true;
    case 'disabled':
      return false;
    case 'custom':
      return policy.ids.includes(skillId);
  }
}

export interface ResolveSkillsInput {
  readonly layers: readonly SkillLayerRoot[];
  readonly managedPolicy: SkillSelectionPolicy;
  readonly hostPolicy: SkillSelectionPolicy;
}

/**
 * Pure 5-layer skill resolver: builtin < host < project < managed < workspace.
 * Disabled skills are omitted before merge (never tombstones, INV-L2-01).
 * Explicit custom selections with missing IDs fail closed (INV-L2-02).
 */
export function resolveSkills(input: ResolveSkillsInput): SkillManifest {
  const byLayer = new Map<SkillLayerSource, SkillLayerRoot>();
  for (const layer of input.layers) {
    byLayer.set(layer.source, layer);
  }

  const availableManaged = new Set<string>();
  const availableHost = new Set<string>();
  const merged = new Map<string, SkillEntry>();

  for (const source of SKILL_LAYER_PRECEDENCE) {
    const root = byLayer.get(source);
    if (root === undefined) continue;
    const candidateIds = listCandidateSkillIds(root);
    for (const id of candidateIds) {
      if (source === 'managed') availableManaged.add(id);
      if (source === 'host') availableHost.add(id);
      if (!layerAllows(source, id, input.managedPolicy, input.hostPolicy)) continue;

      const resolvedPath = path.join(root.rootDir, id);
      const hashed = hashSkillDirectory(resolvedPath);
      const previous = merged.get(id);
      const overrides = previous !== undefined ? [...previous.overrides, previous.source] : [];
      merged.set(id, {
        id,
        source,
        resolvedPath,
        definitionHash: hashed.hash,
        fileCount: hashed.fileCount,
        totalBytes: hashed.totalBytes,
        overrides,
      });
    }
  }

  const missingManagedIds =
    input.managedPolicy.mode === 'custom'
      ? input.managedPolicy.ids.filter((id) => !availableManaged.has(id)).sort()
      : [];
  const missingHostIds =
    input.hostPolicy.mode === 'custom'
      ? input.hostPolicy.ids.filter((id) => !availableHost.has(id)).sort()
      : [];

  if (missingManagedIds.length > 0 || missingHostIds.length > 0) {
    throw new YiDotError(
      'VALIDATION_FAILED',
      `Missing explicitly selected skills (managed: [${missingManagedIds.join(', ')}], host: [${missingHostIds.join(', ')}])`,
      400,
      { missingManagedIds, missingHostIds },
    );
  }

  const selected = [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const manifestHash = computeSha256Hex(
    canonicalJson(
      selected.map((s) => ({
        id: s.id,
        source: s.source,
        definitionHash: s.definitionHash,
      })),
    ),
  );

  return Object.freeze({
    schemaVersion: 1,
    hash: manifestHash,
    selected,
    conflicts: [],
    missingManagedIds: [],
    missingHostIds: [],
  });
}

function copyDirectoryWithoutSymlinks(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir).sort()) {
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      copyDirectoryWithoutSymlinks(src, dst);
    } else if (stat.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

export interface SyncSkillsResult {
  readonly written: readonly string[];
  readonly skipped: readonly string[];
  readonly pruned: readonly string[];
}

export class CapabilityMaterializer {
  syncWorkspaceSkills(targetDir: string, manifest: SkillManifest): SyncSkillsResult {
    fs.mkdirSync(targetDir, { recursive: true });
    const wantedIds = new Set(manifest.selected.map((s) => s.id));
    const written: string[] = [];
    const skipped: string[] = [];
    const pruned: string[] = [];

    for (const existing of fs.readdirSync(targetDir).sort()) {
      if (!wantedIds.has(existing)) {
        fs.rmSync(path.join(targetDir, existing), { recursive: true, force: true });
        pruned.push(existing);
      }
    }

    for (const skill of manifest.selected) {
      const dstDir = path.join(targetDir, skill.id);
      const markerPath = path.join(dstDir, MANIFEST_MARKER_FILE);
      if (fs.existsSync(markerPath)) {
        const currentHash = fs.readFileSync(markerPath, 'utf8').trim();
        if (currentHash === skill.definitionHash) {
          skipped.push(skill.id);
          continue;
        }
      }
      fs.rmSync(dstDir, { recursive: true, force: true });
      copyDirectoryWithoutSymlinks(skill.resolvedPath, dstDir);
      fs.writeFileSync(markerPath, `${skill.definitionHash}\n`, 'utf8');
      written.push(skill.id);
    }

    return Object.freeze({ written, skipped, pruned });
  }
}
