import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineKindSchema, YiDotError } from '@yidot/protocol';
import { z } from 'zod';
import type { ServerConfig } from './types.js';

const PersistedConfigSchema = z
  .object({
    host: z.string().trim().min(1).optional(),
    port: z.number().int().min(0).max(65_535).optional(),
    allowedOrigins: z.array(z.string().trim().min(1)).optional(),
    defaultEngineKind: EngineKindSchema.optional(),
    maxConcurrentContainers: z.number().int().min(1).max(64).optional(),
    otlpEndpoint: z.string().url().optional(),
    otlpAllowInsecureLoopback: z.boolean().optional(),
    allowInsecureLoopbackProviders: z.boolean().optional(),
  })
  .strict();

export interface LoadServerConfigOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultDataDir?: string;
  readonly runnerCliPath?: string;
}

export interface LoadedServerConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly serverConfig: ServerConfig;
}

function parseIntEnv(name: string, raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new YiDotError('VALIDATION_FAILED', `Invalid integer for ${name}: '${raw}'`, 400);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (value < min || value > max) {
    throw new YiDotError('VALIDATION_FAILED', `${name} out of range [${min}, ${max}]: ${value}`, 400);
  }
  return value;
}

function parseOriginsEnv(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function loadOrCreateMasterKey(keyPath: string): Buffer {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath);
    if (existing.byteLength !== 32) {
      throw new YiDotError('VALIDATION_FAILED', 'Persisted master key must be exactly 32 bytes', 400);
    }
    return existing;
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, generated, { mode: 0o600 });
  return generated;
}

function ensureDefaultMountAllowlist(allowlistPath: string): void {
  fs.mkdirSync(path.dirname(allowlistPath), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(allowlistPath)) {
    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({ version: 1, allowedRoots: [], blockedPatterns: [], nonHomeReadOnly: true }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
  }
}

function readPersistedConfig(configPath: string): z.infer<typeof PersistedConfigSchema> {
  if (!fs.existsSync(configPath)) return {};
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    throw new YiDotError('VALIDATION_FAILED', `Malformed JSON in ${configPath}`, 400);
  }
  const parsed = PersistedConfigSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new YiDotError('VALIDATION_FAILED', `Invalid config in ${configPath}: ${parsed.error.message}`, 400);
  }
  return parsed.data;
}

/**
 * Loads server configuration using strict precedence: PersistedConfig > Env > Defaults.
 * Auto-initializes 32-byte master key and fail-closed mount allowlist on first run.
 */
export function loadServerConfig(options: LoadServerConfigOptions = {}): LoadedServerConfig {
  const env = options.env ?? process.env;
  const dataDir = path.resolve(
    env.YIDOT_DATA_DIR?.trim() || options.defaultDataDir || path.join(process.cwd(), '.yidot-data'),
  );
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const persisted = readPersistedConfig(path.join(dataDir, 'config.json'));

  const envHost = env.YIDOT_HOST?.trim() || undefined;
  const envPort = parseIntEnv('YIDOT_PORT', env.YIDOT_PORT, 0, 65_535);
  const envOrigins = parseOriginsEnv(env.YIDOT_ALLOWED_ORIGINS);
  const envMaxContainers = parseIntEnv(
    'YIDOT_MAX_CONCURRENT_CONTAINERS',
    env.YIDOT_MAX_CONCURRENT_CONTAINERS,
    1,
    64,
  );
  const rawEngine = env.YIDOT_DEFAULT_ENGINE_KIND?.trim();
  const envEngine =
    rawEngine !== undefined && rawEngine.length > 0
      ? (() => {
          const parsed = EngineKindSchema.safeParse(rawEngine);
          if (!parsed.success) {
            throw new YiDotError(
              'VALIDATION_FAILED',
              `Invalid YIDOT_DEFAULT_ENGINE_KIND: '${rawEngine}'`,
              400,
            );
          }
          return parsed.data;
        })()
      : undefined;

  const host = persisted.host ?? envHost ?? '127.0.0.1';
  const port = persisted.port ?? envPort ?? 3000;
  const defaultOrigins = [
    'http://127.0.0.1:5173',
    'http://localhost:5173',
    ...(port > 0 ? [`http://${host}:${port}`, `http://localhost:${port}`] : []),
  ];
  const allowedOrigins = persisted.allowedOrigins ?? envOrigins ?? defaultOrigins;
  const defaultEngineKind = persisted.defaultEngineKind ?? envEngine ?? 'coding';
  const maxConcurrentContainers = persisted.maxConcurrentContainers ?? envMaxContainers ?? 4;

  const masterKeyBuffer = loadOrCreateMasterKey(path.join(dataDir, 'secrets', 'master.key'));
  const mountAllowlistPath = path.join(dataDir, 'mount-allowlist.json');
  ensureDefaultMountAllowlist(mountAllowlistPath);

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultRunnerCliPath = path.resolve(moduleDir, '../../runner-coding/dist/cli.js');
  const runnerCliPath = options.runnerCliPath ?? (env.YIDOT_RUNNER_CLI_PATH?.trim() || defaultRunnerCliPath);
  const defaultWebDistDir = path.resolve(moduleDir, '../../web/dist/app');
  const envWebDistDir = env.YIDOT_WEB_DIST_DIR?.trim() || undefined;
  const staticWebDir =
    envWebDistDir !== undefined
      ? path.resolve(envWebDistDir)
      : fs.existsSync(path.join(defaultWebDistDir, 'index.html'))
        ? defaultWebDistDir
        : undefined;

  const otlpEndpoint = persisted.otlpEndpoint ?? (env.YIDOT_OTLP_ENDPOINT?.trim() || undefined);
  const otlpAllowInsecureLoopback =
    persisted.otlpAllowInsecureLoopback ?? env.YIDOT_OTLP_ALLOW_INSECURE_LOOPBACK === 'true';
  const allowInsecureLoopbackProviders =
    persisted.allowInsecureLoopbackProviders ?? env.YIDOT_ALLOW_INSECURE_LOOPBACK_PROVIDERS === 'true';

  const serverConfig: ServerConfig = {
    dbPath: path.join(dataDir, 'yidot.sqlite'),
    durableStorageDir: path.join(dataDir, 'durable-sessions'),
    masterKeyBuffer,
    masterKeyId: 'k1',
    mountAllowlistPath,
    runnerCliPath,
    allowedOrigins,
    defaultEngineKind,
    maxConcurrentContainers,
    ...(otlpEndpoint !== undefined ? { otlpEndpoint } : {}),
    otlpAllowInsecureLoopback,
    allowInsecureLoopbackProviders,
    ...(staticWebDir !== undefined ? { staticWebDir } : {}),
  };

  return { host, port, dataDir, serverConfig };
}
