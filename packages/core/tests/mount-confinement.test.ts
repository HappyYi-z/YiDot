import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MountConfinementPolicy, formatDockerMountArgs } from '../src/index.js';

function createDirLink(target: string, linkPath: string): void {
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, linkPath, type);
}

describe('L6 MountConfinementPolicy (fail-closed, realpath/junction escape, overlap, precedence)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('fails closed when mount-allowlist.json is missing, invalid JSON, has unknown fields, or has relative roots', () => {
    const root = makeTempDir('yidot-mnt-fail-');
    const allowlistPath = path.join(root, 'mount-allowlist.json');
    const allowedDir = path.join(root, 'projects');
    fs.mkdirSync(allowedDir, { recursive: true });

    const policy = new MountConfinementPolicy({ allowlistPath });
    expect(policy.canBrowseHostPath(allowedDir)).toBe(false);
    expect(() =>
      policy.resolveContainerMounts(
        [{ hostPath: allowedDir, containerPath: 'proj', readonly: true }],
        { isHomeWorkspace: true },
      ),
    ).toThrowError(expect.objectContaining({ code: 'MOUNT_POLICY_DENIED', httpStatus: 403 }));

    fs.writeFileSync(allowlistPath, '{ not-json', 'utf8');
    expect(policy.canBrowseHostPath(allowedDir)).toBe(false);

    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({ allowedRoots: [{ path: allowedDir, allowReadWrite: true }], unexpectedField: true }),
      'utf8',
    );
    expect(policy.canBrowseHostPath(allowedDir)).toBe(false);

    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({ version: 1, allowedRoots: [{ path: './relative-root', allowReadWrite: false }] }),
      'utf8',
    );
    expect(policy.canBrowseHostPath(allowedDir)).toBe(false);
  });

  it('blocks symlink/junction escapes, sensitive files, dataDir (inside, ancestor, and ..-prefixed entry), and colon injection', () => {
    const root = makeTempDir('yidot-mnt-sec-');
    const allowlistPath = path.join(root, 'mount-allowlist.json');
    const allowedRoot = path.join(root, 'allowed');
    const outsideSecret = path.join(root, 'outside-secret');
    const dataDir = path.join(allowedRoot, 'yidot-data');
    const dotDotSecret = path.join(dataDir, '..secret');
    const safeSub = path.join(allowedRoot, 'safe-repo');
    const sshDir = path.join(allowedRoot, '.ssh');
    const envFile = path.join(safeSub, '.env.local');
    const dockerSock = path.join(safeSub, 'docker.sock');
    const pemFile = path.join(safeSub, 'private.pem');

    fs.mkdirSync(safeSub, { recursive: true });
    fs.mkdirSync(outsideSecret, { recursive: true });
    fs.mkdirSync(dotDotSecret, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(envFile, 'SECRET=1', 'utf8');
    fs.writeFileSync(dockerSock, 'sock', 'utf8');
    fs.writeFileSync(pemFile, 'pem', 'utf8');

    const escapeLink = path.join(allowedRoot, 'escape-link');
    const sshLink = path.join(safeSub, 'ssh-link');
    createDirLink(outsideSecret, escapeLink);
    createDirLink(sshDir, sshLink);

    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({
        version: 1,
        allowedRoots: [{ path: allowedRoot, allowReadWrite: true }],
        blockedPatterns: ['custom-secret-dir'],
        nonHomeReadOnly: true,
      }),
      'utf8',
    );
    const customBlocked = path.join(safeSub, 'custom-secret-dir');
    fs.mkdirSync(customBlocked, { recursive: true });

    const policy = new MountConfinementPolicy({ allowlistPath, dataDir });

    expect(policy.canBrowseHostPath(safeSub)).toBe(true);
    for (const forbidden of [
      escapeLink,
      sshLink,
      sshDir,
      envFile,
      dockerSock,
      pemFile,
      dataDir,
      dotDotSecret, // Regression: dataDir/..secret MUST be blocked
      allowedRoot,  // Ancestor of dataDir MUST be blocked
      customBlocked,
      `${safeSub}:ads`, // Non-drive colon injection
      './relative-path',
    ]) {
      expect(policy.canBrowseHostPath(forbidden)).toBe(false);
      expect(() =>
        policy.resolveContainerMounts(
          [{ hostPath: forbidden, containerPath: 'target', readonly: true }],
          { isHomeWorkspace: true },
        ),
      ).toThrowError(expect.objectContaining({ code: 'MOUNT_POLICY_DENIED', httpStatus: 403 }));
    }
  });

  it('applies most-specific root precedence, forces non-Home readonly, formats Docker args, and blocks sorted-adjacent overlap bypasses', () => {
    const root = makeTempDir('yidot-mnt-prec-');
    const allowlistPath = path.join(root, 'mount-allowlist.json');
    const parentRw = path.join(root, 'workspace-roots');
    const rwSibling = path.join(parentRw, 'rw-child');
    const roChild = path.join(parentRw, 'ro-child');
    const roGrandchild = path.join(roChild, 'nested');

    fs.mkdirSync(rwSibling, { recursive: true });
    fs.mkdirSync(roGrandchild, { recursive: true });

    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({
        version: 1,
        allowedRoots: [
          { path: parentRw, allowReadWrite: true },
          { path: roChild, allowReadWrite: false },
        ],
        blockedPatterns: [],
        nonHomeReadOnly: true,
      }),
      'utf8',
    );

    const policy = new MountConfinementPolicy({ allowlistPath });

    const homePlan = policy.resolveContainerMounts(
      [
        { hostPath: rwSibling, containerPath: 'work/rw', readonly: false },
        { hostPath: roGrandchild, containerPath: 'work/ro', readonly: false },
      ],
      { isHomeWorkspace: true },
    );
    expect(homePlan.mounts).toHaveLength(2);
    expect(homePlan.mounts[0]?.readonly).toBe(false);
    expect(homePlan.mounts[1]?.readonly).toBe(true);
    const dockerArgs = formatDockerMountArgs(homePlan);
    expect(dockerArgs).toEqual([
      '--mount',
      `type=bind,source=${homePlan.mounts[0]?.realHostPath},target=/workspace/extra/work/rw`,
      '--mount',
      `type=bind,source=${homePlan.mounts[1]?.realHostPath},target=/workspace/extra/work/ro,readonly`,
    ]);

    const nonHomePlan = policy.resolveContainerMounts(
      [{ hostPath: rwSibling, containerPath: 'work/rw', readonly: false }],
      { isHomeWorkspace: false },
    );
    expect(nonHomePlan.mounts[0]?.readonly).toBe(true);

    // Includes regression batch ['a', 'a-b', 'a/c'] that defeats naive sorted-adjacent checks!
    const invalidMountBatches: readonly (readonly unknown[])[] = [
      [
        { hostPath: rwSibling, containerPath: 'a', readonly: true },
        { hostPath: roGrandchild, containerPath: 'a-b', readonly: true },
        { hostPath: roGrandchild, containerPath: 'a/c', readonly: true },
      ],
      [
        { hostPath: rwSibling, containerPath: 'a', readonly: true },
        { hostPath: roGrandchild, containerPath: 'a/b', readonly: true },
      ],
      [
        { hostPath: rwSibling, containerPath: 'dup', readonly: true },
        { hostPath: roGrandchild, containerPath: 'dup', readonly: true },
      ],
      [{ hostPath: rwSibling, containerPath: '../escape', readonly: true }],
      [{ hostPath: rwSibling, containerPath: '/absolute/target', readonly: true }],
      [{ hostPath: rwSibling, containerPath: 'bad,comma', readonly: true }],
      [{ hostPath: rwSibling, containerPath: 'bad:colon', readonly: true }],
      [{ hostPath: rwSibling, containerPath: 'bad\u0000nul', readonly: true }],
      [{ hostPath: rwSibling, containerPath: 'ok', readonly: true, unknownField: 123 }],
      [{ hostPath: `${rwSibling},readonly=false`, containerPath: 'ok', readonly: true }],
    ];

    for (const batch of invalidMountBatches) {
      expect(() => policy.resolveContainerMounts(batch, { isHomeWorkspace: true })).toThrowError(
        expect.objectContaining({ code: 'MOUNT_POLICY_DENIED', httpStatus: 403 }),
      );
    }
  });
});
