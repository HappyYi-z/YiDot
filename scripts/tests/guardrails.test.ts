import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanGlossary } from '../check-glossary.mjs';
import { scanSizes } from '../check-size.mjs';
import { scanBoundaries } from '../check-boundaries.mjs';

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-guardrails-'));
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

describe('CI Architecture, Boundary, Glossary, and Size Guardrails', () => {
  it('check-glossary detects banned legacy tokens and passes clean files', () => {
    const root = makeTempRepo();
    try {
      writeFile(
        root,
        'packages/core/src/clean.ts',
        'export const workspaceId = "ws_1";\n',
      );
      expect(scanGlossary(root)).toEqual([]);

      const banned = 'mini' + 'claw';
      const legacyTable = 'registered_' + 'groups';
      const chiefCheck = "=== 'Chi" + "ef'";
      writeFile(
        root,
        'packages/core/src/bad.ts',
        `export const a = "${banned}";\nexport const sql = "SELECT * FROM ${legacyTable}";\nexport const isC = (x: string) => x ${chiefCheck};\n`,
      );
      const violations = scanGlossary(root);
      expect(violations.length).toBeGreaterThanOrEqual(3);
      expect(violations.some((v) => v.file.endsWith('bad.ts'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('check-size rejects files exceeding 600 physical lines and warns above 400', () => {
    const root = makeTempRepo();
    try {
      writeFile(
        root,
        'packages/core/src/ok.ts',
        Array.from({ length: 100 }, (_, i) => `export const x${i} = ${i};`).join(
          '\n',
        ),
      );
      writeFile(
        root,
        'packages/core/src/warn.ts',
        Array.from({ length: 420 }, (_, i) => `export const w${i} = ${i};`).join(
          '\n',
        ),
      );
      writeFile(
        root,
        'packages/core/src/too-big.ts',
        Array.from({ length: 605 }, (_, i) => `export const b${i} = ${i};`).join(
          '\n',
        ),
      );

      const report = scanSizes(root);
      expect(report.warnings.some((w) => w.file.endsWith('warn.ts'))).toBe(
        true,
      );
      expect(report.errors.some((e) => e.file.endsWith('too-big.ts'))).toBe(
        true,
      );
      expect(report.errors.some((e) => e.file.endsWith('ok.ts'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('check-boundaries enforces single schema library (manifest + import), package DAG, core layer DAG, barrel imports, and zero cycles', () => {
    const root = makeTempRepo();
    try {
      // 1. Forbidden second schema library in package.json AND source
      writeFile(
        root,
        'packages/core/package.json',
        JSON.stringify({ name: '@yidot/core', dependencies: { ajv: '8.20.0' } }),
      );
      writeFile(
        root,
        'packages/core/src/bad-schema.ts',
        "import Ajv from 'ajv';\nexport const bad = Ajv;\n",
      );

      // 2. Illegal reverse package dependency: core -> server
      writeFile(
        root,
        'packages/core/src/bad-dep.ts',
        "import { x } from '@yidot/server';\nexport const y = x;\n",
      );

      // 3. Cross-package deep internal import & relative escape
      writeFile(
        root,
        'packages/core/src/bad-deep.ts',
        "import { parseUserId } from '@yidot/protocol/src/ids.js';\nimport { parseDotId } from '../../protocol/src/ids.js';\nexport const ids = [parseUserId, parseDotId];\n",
      );

      // 4. Core internal layer reverse import (L7 db -> L6 security) & cross-layer internal import (L6 security -> ../db/database-context.js)
      writeFile(
        root,
        'packages/core/src/db/database-context.ts',
        'export const dbMarker = 1;\n',
      );
      writeFile(
        root,
        'packages/core/src/db/index.ts',
        "export { dbMarker } from './database-context.js';\n",
      );
      writeFile(
        root,
        'packages/core/src/db/bad-reverse.ts',
        "import { auth } from '../security/index.js';\nexport const r = auth;\n",
      );
      writeFile(
        root,
        'packages/core/src/security/index.ts',
        'export const auth = 1;\n',
      );
      writeFile(
        root,
        'packages/core/src/security/bad-internal.ts',
        "import { dbMarker } from '../db/database-context.js';\nexport const leak = dbMarker;\n",
      );
      writeFile(
        root,
        'packages/core/src/security/good-barrel.ts',
        "import { dbMarker } from '../db/index.js';\nexport const ok = dbMarker;\n",
      );

      // 5. Circular dependency: a.ts -> b.ts -> a.ts
      writeFile(
        root,
        'packages/server/src/cycle-a.ts',
        "import { b } from './cycle-b.js';\nexport const a = b;\n",
      );
      writeFile(
        root,
        'packages/server/src/cycle-b.ts',
        "import { a } from './cycle-a.js';\nexport const b = a;\n",
      );

      // 6. Server -> runner-coding & sync subprocess & global db singleton
      writeFile(
        root,
        'packages/server/src/bad-server.ts',
        "import { r } from '@yidot/runner-coding';\nimport { execSync } from 'node:child_process';\nexport const z = [r, execSync];\n",
      );
      writeFile(
        root,
        'packages/core/src/bad-singleton.ts',
        'export function bindFooDatabase(db: unknown) { return db; }\n',
      );

      const violations = scanBoundaries(root);
      const byRule = (rule: string) => violations.filter((v) => v.rule === rule);

      expect(byRule('single-schema-library').length).toBeGreaterThanOrEqual(2);
      expect(byRule('package-dag-direction').length).toBeGreaterThanOrEqual(2);
      expect(byRule('no-cross-package-internal-import')[0]?.message).toContain(
        "'@yidot/protocol'",
      );
      expect(byRule('no-cross-package-relative-import')[0]?.message).toContain(
        "'@yidot/protocol'",
      );
      expect(byRule('core-layer-dag-direction')).toHaveLength(1);
      expect(byRule('no-cross-layer-internal-import')[0]?.message).toContain(
        "'../db/index.js'",
      );
      expect(byRule('no-circular-dependency')[0]?.message).toContain(
        'cycle-a.ts -> packages/server/src/cycle-b.ts -> packages/server/src/cycle-a.ts',
      );
      expect(byRule('no-sync-subprocess').length).toBeGreaterThanOrEqual(1);
      expect(byRule('no-global-db-singleton')).toHaveLength(1);
      expect(
        violations.some((v) => v.file.endsWith('good-barrel.ts')),
      ).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
