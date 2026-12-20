import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import {
  createExpectAssertions,
  createStorageConformance,
} from '@earendil-works/pi-durable/testing';

describe('Suite 5A: Upstream @earendil-works/pi-durable Storage Conformance (24 cases)', () => {
  const cases = createStorageConformance({
    assertions: createExpectAssertions(expect),
    withStorage: async (use) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-conformance-'));
      const dbPath = path.join(dir, 'session.sqlite');
      const storage = await openNodeSqliteStorage(dbPath);
      try {
        await use(storage);
      } finally {
        await storage.close(BACKGROUND_CONTEXT);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  });

  for (const conformanceCase of cases) {
    it(conformanceCase.name, async () => {
      await conformanceCase.run();
    });
  }
});
