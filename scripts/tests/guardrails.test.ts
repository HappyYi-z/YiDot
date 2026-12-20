import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanGlossary } from '../check-glossary.mjs';
import { scanSizes } from '../check-size.mjs';
import { scanArchitecture } from '../check-arch.mjs';

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-guardrails-'));
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

describe('CI Architecture, Glossary, and Size Guardrails', () => {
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

  it('check-arch blocks forbidden cross-package imports, ajv/typebox leaks, sync exec, and global db binders', () => {
    const root = makeTempRepo();
    try {
      // Valid isolated ajv leaf
      writeFile(
        root,
        'packages/core/src/mcp/schema-validator.ts',
        "import { Ajv2020 } from 'ajv/dist/2020.js';\nexport const v = Ajv2020;\n",
      );
      // Illegal ajv leak in core
      writeFile(
        root,
        'packages/core/src/bad-ajv.ts',
        "import Ajv from 'ajv';\nexport const bad = Ajv;\n",
      );
      // Illegal reverse package import: core -> server
      writeFile(
        root,
        'packages/core/src/bad-dep.ts',
        "import { x } from '@yidot/server';\nexport const y = x;\n",
      );
      // Illegal server -> runner-coding direct import & execSync
      writeFile(
        root,
        'packages/server/src/bad-server.ts',
        "import { r } from '@yidot/runner-coding';\nimport { execSync } from 'node:child_process';\nexport const z = [r, execSync];\n",
      );
      // Illegal typebox outside runner-coding
      writeFile(
        root,
        'packages/runtime-durable/src/bad-tb.ts',
        "import { Type } from 'typebox';\nexport const t = Type;\n",
      );
      // Illegal module-level bind*Database singleton pattern
      writeFile(
        root,
        'packages/core/src/bad-singleton.ts',
        'export function bindFooDatabase(db: unknown) { return db; }\n',
      );

      const violations = scanArchitecture(root);
      const files = new Set(violations.map((v) => v.file));
      expect(files.has('packages/core/src/mcp/schema-validator.ts')).toBe(
        false,
      );
      expect(files.has('packages/core/src/bad-ajv.ts')).toBe(true);
      expect(files.has('packages/core/src/bad-dep.ts')).toBe(true);
      expect(files.has('packages/server/src/bad-server.ts')).toBe(true);
      expect(files.has('packages/runtime-durable/src/bad-tb.ts')).toBe(true);
      expect(files.has('packages/core/src/bad-singleton.ts')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
