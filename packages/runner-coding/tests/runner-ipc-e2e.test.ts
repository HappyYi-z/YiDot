import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_RUNNER_FRAME_BYTES,
  RUNNER_FRAME_PREFIX,
  RunnerToHostFrameSchema,
  parseRunId,
  parseSessionId,
  parseTurnId,
  type HostToRunnerFrame,
  type RunnerToHostFrame,
} from '@yidot/protocol';
import { FrameChannel } from '../src/frame-channel.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(testDir, '../dist/cli.js');

const servers: http.Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s !== undefined) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
});

async function startMockModelServer(
  handler: (body: Record<string, unknown>, req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseUrl: string; seenAuth: string[] }> {
  const seenAuth: string[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      handler(parsed, req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected address');
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, seenAuth };
}

function sendFrameToProc(stdin: NodeJS.WritableStream, frame: HostToRunnerFrame): void {
  stdin.write(`${RUNNER_FRAME_PREFIX}${JSON.stringify(frame)}\n`);
}

describe('L4 FrameChannel & Coding Runner Subprocess IPC', () => {
  it('encodes/decodes sentinel frames, ignores stray lines, enforces 4 MiB limit, and correlates broker RPCs', async () => {
    const input = new PassThrough();
    const sent: HostToRunnerFrame[] = [];
    const errors: Error[] = [];

    const channel = new FrameChannel({
      input,
      send: (frame) => {
        sent.push(frame as unknown as HostToRunnerFrame);
      },
      onFrame: (frame) => {
        if (frame.type === 'broker_response') {
          // Handled internally by callBroker
        }
      },
      onError: (err) => errors.push(err),
    });

    // Stray noise ignored cleanly
    input.write('random sdk warning line\n');
    expect(errors).toHaveLength(0);

    // Oversized frame rejected before JSON.parse
    const oversized = `${RUNNER_FRAME_PREFIX}${'x'.repeat(MAX_RUNNER_FRAME_BYTES + 16)}\n`;
    input.write(oversized);
    await new Promise((r) => setTimeout(r, 20));
    expect(errors.length).toBeGreaterThanOrEqual(1);

    // Concurrent broker RPC correlation
    const runId = parseRunId('run-rpc-1');
    const p1 = channel.callBroker(runId, 'tool.echo', { n: 1 });
    const p2 = channel.callBroker(runId, 'tool.echo', { n: 2 });
    const req1 = sent[0] as unknown as Extract<RunnerToHostFrame, { type: 'broker_request' }>;
    const req2 = sent[1] as unknown as Extract<RunnerToHostFrame, { type: 'broker_request' }>;
    expect(req1.rpcId).not.toBe(req2.rpcId);

    // Respond out of order
    input.write(
      `${RUNNER_FRAME_PREFIX}${JSON.stringify({ type: 'broker_response', rpcId: req2.rpcId, ok: true, result: 20 })}\n`,
    );
    input.write(
      `${RUNNER_FRAME_PREFIX}${JSON.stringify({ type: 'broker_response', rpcId: req1.rpcId, ok: true, result: 10 })}\n`,
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(10);
    expect(r2).toBe(20);
    channel.close();
  });

  it('spawns real cli.js subprocess, executes tool broker round-trip, handles autoCompactEnabled, and supports abort_run', async () => {
    let callCount = 0;
    const mock = await startMockModelServer((body, _req, res) => {
      callCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.prompt === 'abort-slow') {
        const timer = setTimeout(() => {
          res.end(JSON.stringify({ text: 'too late', usage: { inputTokens: 1, outputTokens: 1 } }));
        }, 2_000);
        timer.unref();
        return;
      }
      if (callCount === 1) {
        res.end(
          JSON.stringify({
            text: 'Checking tool first',
            toolCalls: [{ toolCallId: 'tc-1', toolName: 'math.add', args: { a: 2, b: 3 } }],
            usage: { inputTokens: 200, outputTokens: 15 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          text: 'Final answer is 5',
          usage: { inputTokens: 220, outputTokens: 10 },
        }),
      );
    });

    const child = spawn(process.execPath, [cliPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const frames: RunnerToHostFrame[] = [];
    const stderrChunks: string[] = [];
    child.stderr.on('data', (c: Buffer) => stderrChunks.push(c.toString('utf8')));

    let resolveSettled: (() => void) | null = null;
    let settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.startsWith(RUNNER_FRAME_PREFIX)) {
        throw new Error(`Corrupted non-prefixed stdout line: ${line}`);
      }
      const parsed = RunnerToHostFrameSchema.parse(
        JSON.parse(line.slice(RUNNER_FRAME_PREFIX.length)),
      );
      frames.push(parsed);
      if (parsed.type === 'broker_request') {
        sendFrameToProc(child.stdin, {
          type: 'broker_response',
          rpcId: parsed.rpcId,
          ok: true,
          result: { sum: 5 },
        });
      }
      if (parsed.type === 'run_settled') {
        resolveSettled?.();
      }
    });

    const runId1 = parseRunId('run-sub-1');
    sendFrameToProc(child.stdin, {
      type: 'start_run',
      envelope: {
        protocolVersion: 1,
        runId: runId1,
        sessionId: parseSessionId('s-sub-1'),
        turnId: parseTurnId('t-sub-1'),
        workspacePath: process.cwd(),
        prompt: 'Compute 2+3',
        systemPrompt: 'Be concise.',
        modelId: 'test-model',
        modelProxy: { baseUrl: mock.baseUrl, ephemeralToken: 'tok_ephemeral_1234567890' },
        autoCompactEnabled: true,
        compactThresholdTokens: 100,
        allowTools: true,
        toolNames: ['math.add'],
        maxTurns: 4,
      },
    });

    await settledPromise;
    expect(mock.seenAuth.every((a) => a === 'Bearer tok_ephemeral_1234567890')).toBe(true);
    expect(frames.some((f) => f.type === 'ready')).toBe(true);
    expect(frames.some((f) => f.type === 'broker_request' && f.method === 'math.add')).toBe(true);
    expect(
      frames.some((f) => f.type === 'runtime_event' && f.event.type === 'compaction_start'),
    ).toBe(true);
    expect(
      frames.some((f) => f.type === 'runtime_event' && f.event.type === 'compaction_end'),
    ).toBe(true);
    const settled1 = frames.find((f) => f.type === 'run_settled');
    expect(settled1?.type === 'run_settled' && settled1.result.text).toBe('Final answer is 5');

    // Second run: abort in flight
    frames.length = 0;
    settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const runId2 = parseRunId('run-sub-2');
    sendFrameToProc(child.stdin, {
      type: 'start_run',
      envelope: {
        protocolVersion: 1,
        runId: runId2,
        sessionId: parseSessionId('s-sub-1'),
        turnId: parseTurnId('t-sub-2'),
        workspacePath: process.cwd(),
        prompt: 'abort-slow',
        systemPrompt: 'Be concise.',
        modelId: 'test-model',
        modelProxy: { baseUrl: mock.baseUrl, ephemeralToken: 'tok_ephemeral_abcdef1234' },
        autoCompactEnabled: false,
        allowTools: false,
        toolNames: [],
        maxTurns: 2,
      },
    });
    setTimeout(() => {
      sendFrameToProc(child.stdin, { type: 'abort_run', runId: runId2, reason: 'user_cancel' });
    }, 60);
    await settledPromise;
    const settled2 = frames.find((f) => f.type === 'run_settled');
    expect(
      settled2?.type === 'run_settled' && settled2.result.finalizationReason === 'interrupted',
    ).toBe(true);

    sendFrameToProc(child.stdin, { type: 'shutdown' });
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    rl.close();
  });
});
