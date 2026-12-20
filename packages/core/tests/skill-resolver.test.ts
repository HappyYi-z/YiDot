import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { YiDotError } from '@yidot/protocol';
import {
  CapabilityMaterializer,
  hashSkillDirectory,
  resolveSkills,
} from '../src/capabilities/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-skill-'));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(rootDir: string, skillId: string, files: Record<string, string>): string {
  const skillDir = path.join(rootDir, skillId);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(skillDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return skillDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('L2 SkillResolver & CapabilityMaterializer (INV-L2-01, INV-L2-02, INV-L2-05)', () => {
  it('resolves 5-layer precedence and treats disabled as non-tombstone (INV-L2-01)', () => {
    const base = makeTempDir();
    const builtin = path.join(base, 'builtin');
    const host = path.join(base, 'host');
    const project = path.join(base, 'project');
    const managed = path.join(base, 'managed');
    const workspace = path.join(base, 'workspace');

    writeSkill(builtin, 'alpha', { 'SKILL.md': '# alpha builtin' });
    writeSkill(host, 'alpha', { 'SKILL.md': '# alpha host' });
    writeSkill(project, 'alpha', { 'SKILL.md': '# alpha project' });
    writeSkill(managed, 'alpha', { 'SKILL.md': '# alpha managed' });
    writeSkill(workspace, 'alpha', { 'SKILL.md': '# alpha workspace' });

    // Workspace wins when enabled
    const manifestAll = resolveSkills({
      layers: [
        { source: 'builtin', rootDir: builtin },
        { source: 'host', rootDir: host },
        { source: 'project', rootDir: project },
        { source: 'managed', rootDir: managed },
        { source: 'workspace', rootDir: workspace },
      ],
      managedPolicy: { mode: 'inherit' },
      hostPolicy: { mode: 'inherit' },
    });
    const alphaWin = manifestAll.selected.find((s) => s.id === 'alpha');
    expect(alphaWin?.source).toBe('workspace');
    expect(alphaWin?.overrides).toEqual(['builtin', 'host', 'project', 'managed']);

    // Workspace disables alpha -> falls back to managed (NOT tombstone!)
    const manifestFallback = resolveSkills({
      layers: [
        { source: 'builtin', rootDir: builtin },
        { source: 'host', rootDir: host },
        { source: 'project', rootDir: project },
        { source: 'managed', rootDir: managed },
        { source: 'workspace', rootDir: workspace, disabledIds: new Set(['alpha']) },
      ],
      managedPolicy: { mode: 'inherit' },
      hostPolicy: { mode: 'inherit' },
    });
    const alphaFallback = manifestFallback.selected.find((s) => s.id === 'alpha');
    expect(alphaFallback?.source).toBe('managed');
  });

  it('fails closed when custom skill selection references missing skill IDs (INV-L2-02)', () => {
    const base = makeTempDir();
    const managed = path.join(base, 'managed');
    const host = path.join(base, 'host');
    writeSkill(managed, 'present', { 'SKILL.md': '# ok' });

    expect(() =>
      resolveSkills({
        layers: [
          { source: 'host', rootDir: host },
          { source: 'managed', rootDir: managed },
        ],
        managedPolicy: { mode: 'custom', ids: ['present', 'missing-skill'] },
        hostPolicy: { mode: 'disabled' },
      }),
    ).toThrow(YiDotError);

    expect(() =>
      resolveSkills({
        layers: [
          { source: 'host', rootDir: host },
          { source: 'managed', rootDir: managed },
        ],
        managedPolicy: { mode: 'inherit' },
        hostPolicy: { mode: 'custom', ids: ['absent-host-skill'] },
      }),
    ).toThrow(YiDotError);
  });

  it('produces deterministic recursive hashes without following symlinks and enforces file/byte caps (INV-L2-05)', () => {
    const base = makeTempDir();
    const s1 = writeSkill(base, 's1', {
      'SKILL.md': '# hello',
      'scripts/run.sh': 'echo hi\n',
    });
    const s2 = writeSkill(base, 's2', {
      'scripts/run.sh': 'echo hi\n',
      'SKILL.md': '# hello',
    });
    expect(hashSkillDirectory(s1).hash).toBe(hashSkillDirectory(s2).hash);

    // Changing a single byte invalidates the hash
    fs.writeFileSync(path.join(s2, 'scripts/run.sh'), 'echo bye\n', 'utf8');
    expect(hashSkillDirectory(s1).hash).not.toBe(hashSkillDirectory(s2).hash);

    // Reject symlinks without following target
    const outsideFile = path.join(base, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'secret', 'utf8');
    const symlinkSkill = writeSkill(base, 'sym', { 'SKILL.md': '# sym' });
    const linkPath = path.join(symlinkSkill, 'escape.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may forbid symlinks; test skips only link creation
    }
    if (symlinkCreated) {
      const hashed = hashSkillDirectory(symlinkSkill);
      // Symlink target content must NOT be read (changing target file does not alter hash)
      const before = hashed.hash;
      fs.writeFileSync(outsideFile, 'different-secret-content', 'utf8');
      expect(hashSkillDirectory(symlinkSkill).hash).toBe(before);
    }

    // File count cap (> 512 files) fails closed
    const hugeCountDir = path.join(base, 'huge-count');
    fs.mkdirSync(hugeCountDir, { recursive: true });
    for (let i = 0; i < 513; i++) {
      fs.writeFileSync(path.join(hugeCountDir, `f-${i}.txt`), 'x', 'utf8');
    }
    expect(() => hashSkillDirectory(hugeCountDir)).toThrow(YiDotError);

    // Total bytes cap (> 4 MiB) fails closed
    const hugeBytesDir = path.join(base, 'huge-bytes');
    fs.mkdirSync(hugeBytesDir, { recursive: true });
    fs.writeFileSync(path.join(hugeBytesDir, 'big.bin'), Buffer.alloc(4 * 1024 * 1024 + 1, 65));
    expect(() => hashSkillDirectory(hugeBytesDir)).toThrow(YiDotError);
  });

  it('materializes resolved skills and prunes ghost directories no longer in manifest', () => {
    const base = makeTempDir();
    const managed = path.join(base, 'managed');
    const target = path.join(base, 'runtime-skills');
    writeSkill(managed, 'keep-me', { 'SKILL.md': '# v1' });
    writeSkill(managed, 'drop-me', { 'SKILL.md': '# old' });

    const materializer = new CapabilityMaterializer();
    const m1 = resolveSkills({
      layers: [{ source: 'managed', rootDir: managed }],
      managedPolicy: { mode: 'inherit' },
      hostPolicy: { mode: 'disabled' },
    });
    const r1 = materializer.syncWorkspaceSkills(target, m1);
    expect(r1.written).toEqual(['drop-me', 'keep-me']);
    expect(r1.pruned).toEqual([]);
    expect(fs.existsSync(path.join(target, 'drop-me', 'SKILL.md'))).toBe(true);

    // Remove drop-me from source and re-sync -> ghost pruned, unchanged keep-me skipped
    fs.rmSync(path.join(managed, 'drop-me'), { recursive: true, force: true });
    const m2 = resolveSkills({
      layers: [{ source: 'managed', rootDir: managed }],
      managedPolicy: { mode: 'inherit' },
      hostPolicy: { mode: 'disabled' },
    });
    const r2 = materializer.syncWorkspaceSkills(target, m2);
    expect(r2.written).toEqual([]);
    expect(r2.skipped).toEqual(['keep-me']);
    expect(r2.pruned).toEqual(['drop-me']);
    expect(fs.existsSync(path.join(target, 'drop-me'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'keep-me', 'SKILL.md'))).toBe(true);
  });
});
