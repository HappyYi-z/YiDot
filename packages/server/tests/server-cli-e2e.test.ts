import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { YiDotError } from '@yidot/protocol';
import { loadServerConfig } from '../src/config-loader.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const serverCliPath = path.resolve(testDir, '../dist/cli.js');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yidot-cli-'));
  tempDirs.push(dir);
  return dir;
}

describe('L1 loadServerConfig precedence (PersistedConfig > Env > Defaults)', () => {
  it('applies defaults, env override, persisted config override, key reuse, and fail-closed Zod validation', () => {
    const dir = makeTempDir();

    // 1. Defaults + auto-bootstrap master.key & mount-allowlist.json
    const def = loadServerConfig({ env: { YIDOT_DATA_DIR: dir } });
    expect(def.host).toBe('127.0.0.1');
    expect(def.port).toBe(3000);
    expect(def.serverConfig.defaultEngineKind).toBe('coding');
    expect(def.serverConfig.maxConcurrentContainers).toBe(4);
    expect(def.serverConfig.masterKeyBuffer.byteLength).toBe(32);
    expect(fs.existsSync(def.serverConfig.mountAllowlistPath)).toBe(true);

    // Master key is reused deterministically across restarts
    const defAgain = loadServerConfig({ env: { YIDOT_DATA_DIR: dir } });
    expect(Buffer.from(defAgain.serverConfig.masterKeyBuffer).equals(Buffer.from(def.serverConfig.masterKeyBuffer))).toBe(true);

    // 2. Env overrides defaults
    const envCfg = loadServerConfig({
      env: {
        YIDOT_DATA_DIR: dir,
        YIDOT_HOST: '0.0.0.0',
        YIDOT_PORT: '4040',
        YIDOT_DEFAULT_ENGINE_KIND: 'durable',
        YIDOT_MAX_CONCURRENT_CONTAINERS: '6',
        YIDOT_ALLOWED_ORIGINS: 'http://localhost:5173, https://app.example.com',
      },
    });
    expect(envCfg.host).toBe('0.0.0.0');
    expect(envCfg.port).toBe(4040);
    expect(envCfg.serverConfig.defaultEngineKind).toBe('durable');
    expect(envCfg.serverConfig.maxConcurrentContainers).toBe(6);
    expect(envCfg.serverConfig.allowedOrigins).toEqual(['http://localhost:5173', 'https://app.example.com']);

    // 3. Persisted config.json overrides Env
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ port: 5050, defaultEngineKind: 'coding', maxConcurrentContainers: 2 }),
      'utf8',
    );
    const persistedCfg = loadServerConfig({
      env: {
        YIDOT_DATA_DIR: dir,
        YIDOT_PORT: '4040',
        YIDOT_DEFAULT_ENGINE_KIND: 'durable',
        YIDOT_MAX_CONCURRENT_CONTAINERS: '6',
      },
    });
    expect(persistedCfg.port).toBe(5050);
    expect(persistedCfg.serverConfig.defaultEngineKind).toBe('coding');
    expect(persistedCfg.serverConfig.maxConcurrentContainers).toBe(2);

    // 4. Invalid env value fails closed
    expect(() =>
      loadServerConfig({ env: { YIDOT_DATA_DIR: dir, YIDOT_PORT: 'not-a-port' } }),
    ).toThrow(YiDotError);
  });
});

describe('L1 standalone server CLI subprocess E2E', () => {
  it('boots node dist/cli.js, serves /api/health and /api/auth/register on file-backed SQLite, and shuts down cleanly', async () => {
    const dir = makeTempDir();
    const child = spawn(process.execPath, [serverCliPath], {
      env: {
        PATH: process.env.PATH ?? '',
        YIDOT_DATA_DIR: dir,
        YIDOT_HOST: '127.0.0.1',
        YIDOT_PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const started = await new Promise<{ port: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI startup timeout')), 10_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited prematurely with code ${String(code)}`));
      });
      rl.on('line', (line) => {
        try {
          const parsed = JSON.parse(line) as { event?: string; port?: number };
          if (parsed.event === 'server.started' && typeof parsed.port === 'number') {
            clearTimeout(timer);
            resolve({ port: parsed.port });
          }
        } catch {
          // ignore non-json
        }
      });
    });

    try {
      const health = await fetch(`http://127.0.0.1:${started.port}/api/health`);
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as { ok: boolean };
      expect(healthJson.ok).toBe(true);

      const reg = await fetch(`http://127.0.0.1:${started.port}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'cliadmin', displayName: 'CLI Admin', password: 'password-12345' }),
      });
      expect(reg.status).toBe(201);
      expect(fs.existsSync(path.join(dir, 'yidot.sqlite'))).toBe(true);
    } finally {
      rl.close();
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
  });
});
