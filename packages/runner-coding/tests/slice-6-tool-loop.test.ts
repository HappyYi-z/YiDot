import { describe, expect, it } from 'vitest';
import {
  YiDotError,
  parseRunId,
  parseSessionId,
  parseTurnId,
  type RunInputEnvelope,
  type RunnerToHostFrame,
} from '@yidot/protocol';
import { CodingSessionRunner, type CodingModelDriver } from '../src/runtime-adapter.js';

function makeEnvelope(overrides: Partial<RunInputEnvelope> = {}): RunInputEnvelope {
  return {
    protocolVersion: 1,
    runId: parseRunId('run_loop_1'),
    sessionId: parseSessionId('sess_loop_1'),
    turnId: parseTurnId('turn_loop_1'),
    workspacePath: process.cwd(),
    prompt: 'find answer',
    systemPrompt: 'sys',
    modelId: 'm1',
    modelProxy: { baseUrl: 'http://127.0.0.1:1', ephemeralToken: 'tok_0123456789abcdef' },
    autoCompactEnabled: false,
    allowTools: true,
    toolNames: ['memory.search', 'math.add'],
    maxTurns: 5,
    ...overrides,
  };
}

describe('Slice 6 P0-2: runner-coding bounded multi-step tool loop', () => {
  it('runs a 2-step tool loop, preserves event ordering, and accumulates usage accurately', async () => {
    const frames: RunnerToHostFrame[] = [];
    let step = 0;
    const seenToolResults: unknown[] = [];

    const driver: CodingModelDriver = {
      complete: async (_env, req) => {
        step += 1;
        seenToolResults.push(structuredClone(req.toolResults));
        if (step === 1) {
          return {
            text: 'Step 1',
            toolCalls: [{ toolCallId: 'tc1', toolName: 'memory.search', args: { query: 'x' } }],
            usage: { inputTokens: 10, outputTokens: 4 },
          };
        }
        if (step === 2) {
          return {
            text: 'Step 2',
            toolCalls: [{ toolCallId: 'tc2', toolName: 'math.add', args: { a: 2, b: 3 } }],
            usage: { inputTokens: 15, outputTokens: 5 },
          };
        }
        return {
          text: 'Done: 5',
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 6 },
        };
      },
    };

    const runner = new CodingSessionRunner({
      send: (f) => frames.push(f),
      driver,
      callBroker: async (_runId, method) => {
        if (method === 'memory.search') return [{ title: 'hit' }];
        return { sum: 5 };
      },
    });

    runner.startRun(makeEnvelope());
    await runner.waitIdle();

    const settled = frames.find((f) => f.type === 'run_settled');
    expect(settled?.type).toBe('run_settled');
    if (settled?.type !== 'run_settled') return;
    expect(settled.result.finalizationReason).toBe('completed');
    expect(settled.result.text).toBe('Done: 5');
    expect(settled.result.usage?.inputTokens).toBe(45);
    expect(settled.result.usage?.outputTokens).toBe(15);
    expect(settled.result.usage?.numTurns).toBe(3);

    const eventSeq = frames
      .filter((f) => f.type === 'runtime_event')
      .map((f) => (f.type === 'runtime_event' ? f.event.type : ''));
    const idxStart1 = eventSeq.indexOf('tool_start');
    const idxEnd1 = eventSeq.indexOf('tool_end');
    const idxLastText = eventSeq.lastIndexOf('text_delta');
    expect(idxStart1).toBeGreaterThanOrEqual(0);
    expect(idxEnd1).toBeGreaterThan(idxStart1);
    expect(idxLastText).toBeGreaterThan(idxEnd1);
    expect((seenToolResults[1] as unknown[]).length).toBe(1);
    expect((seenToolResults[2] as unknown[]).length).toBe(2);
  });

  it('terminates on maxTurns with truncated + MAX_STEPS_EXCEEDED', async () => {
    const frames: RunnerToHostFrame[] = [];
    let calls = 0;
    const runner = new CodingSessionRunner({
      send: (f) => frames.push(f),
      driver: {
        complete: async () => {
          calls += 1;
          return {
            text: `loop-${calls}`,
            toolCalls: [{ toolCallId: `tc-${calls}`, toolName: 'memory.search', args: { query: 'x' } }],
            usage: { inputTokens: 5, outputTokens: 2 },
          };
        },
      },
      callBroker: async () => ({ ok: true }),
    });

    runner.startRun(makeEnvelope({ maxTurns: 2 }));
    await runner.waitIdle();

    expect(calls).toBe(2);
    const settled = frames.find((f) => f.type === 'run_settled');
    expect(settled?.type === 'run_settled' && settled.result.finalizationReason).toBe('truncated');
    expect(settled?.type === 'run_settled' && settled.result.error).toBe('MAX_STEPS_EXCEEDED');
  });

  it('surfaces denied/unknown tools as tool_end(isError=true) without crashing or widening allowed tools', async () => {
    const frames: RunnerToHostFrame[] = [];
    let brokerCalls = 0;
    let step = 0;

    const runner = new CodingSessionRunner({
      send: (f) => frames.push(f),
      driver: {
        complete: async () => {
          step += 1;
          if (step === 1) {
            return {
              text: '',
              toolCalls: [
                { toolCallId: 'tc_denied', toolName: 'shell.exec', args: { cmd: 'whoami' } },
                { toolCallId: 'tc_unknown', toolName: 'memory.search', args: { query: 'z' } },
              ],
              usage: { inputTokens: 5, outputTokens: 2 },
            };
          }
          return { text: 'Handled denied tool.', toolCalls: [], usage: { inputTokens: 8, outputTokens: 3 } };
        },
      },
      callBroker: async (_runId, method) => {
        brokerCalls += 1;
        if (method === 'memory.search') {
          throw new YiDotError('TOOL_NOT_ALLOWED', 'Denied by broker', 403);
        }
        return { shouldNeverRun: true };
      },
    });

    runner.startRun(makeEnvelope({ toolNames: ['memory.search'] }));
    await runner.waitIdle();

    // Disallowed 'shell.exec' MUST NOT even be sent to broker outside allowlist
    expect(brokerCalls).toBe(1);
    const toolEnds = frames.filter(
      (f): f is Extract<RunnerToHostFrame, { type: 'runtime_event' }> =>
        f.type === 'runtime_event' && f.event.type === 'tool_end',
    );
    expect(toolEnds).toHaveLength(2);
    expect(toolEnds.every((f) => f.event.type === 'tool_end' && f.event.isError)).toBe(true);
    const settled = frames.find((f) => f.type === 'run_settled');
    expect(settled?.type === 'run_settled' && settled.result.finalizationReason).toBe('completed');
  });

  it('handles broker timeout cleanly and stops mid-broker on abortRun with zero trailing calls', async () => {
    const framesTimeout: RunnerToHostFrame[] = [];
    let step = 0;
    const timeoutRunner = new CodingSessionRunner({
      send: (f) => framesTimeout.push(f),
      driver: {
        complete: async () => {
          step += 1;
          if (step === 1) {
            return {
              text: '',
              toolCalls: [{ toolCallId: 'tc_slow', toolName: 'memory.search', args: { query: 'hang' } }],
              usage: { inputTokens: 3, outputTokens: 1 },
            };
          }
          return { text: 'Recovered after timeout', toolCalls: [], usage: { inputTokens: 4, outputTokens: 2 } };
        },
      },
      callBroker: (_runId, _method, _params, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new YiDotError('PROVIDER_TIMEOUT', 'Broker timeout', 504)), { once: true });
        }),
    });

    timeoutRunner.startRun(makeEnvelope({ brokerTimeoutMs: 40 }));
    await timeoutRunner.waitIdle();
    const tEnd = framesTimeout.find((f) => f.type === 'runtime_event' && f.event.type === 'tool_end');
    expect(tEnd?.type === 'runtime_event' && tEnd.event.type === 'tool_end' && tEnd.event.isError).toBe(true);

    // Abort mid-broker stops loop immediately
    const framesAbort: RunnerToHostFrame[] = [];
    let modelCalls = 0;
    const abortRunner = new CodingSessionRunner({
      send: (f) => framesAbort.push(f),
      driver: {
        complete: async () => {
          modelCalls += 1;
          return {
            text: '',
            toolCalls: [{ toolCallId: 'tc_abort', toolName: 'memory.search', args: { query: 'wait' } }],
            usage: { inputTokens: 2, outputTokens: 1 },
          };
        },
      },
      callBroker: (_runId, _method, _params, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new YiDotError('TURN_ABORTED', 'Aborted', 409)), { once: true });
        }),
    });

    const runId = parseRunId('run_abort_broker');
    abortRunner.startRun(makeEnvelope({ runId }));
    setTimeout(() => abortRunner.abortRun(runId), 30);
    await abortRunner.waitIdle();

    expect(modelCalls).toBe(1);
    const settledAbort = framesAbort.find((f) => f.type === 'run_settled');
    expect(settledAbort?.type === 'run_settled' && settledAbort.result.finalizationReason).toBe('interrupted');
  });

  it('settles with error when provider throws', async () => {
    const frames: RunnerToHostFrame[] = [];
    const runner = new CodingSessionRunner({
      send: (f) => frames.push(f),
      driver: {
        complete: async () => {
          throw new Error('Model proxy returned HTTP 502');
        },
      },
      callBroker: async () => ({}),
    });
    runner.startRun(makeEnvelope());
    await runner.waitIdle();
    const settled = frames.find((f) => f.type === 'run_settled');
    expect(settled?.type === 'run_settled' && settled.result.finalizationReason).toBe('error');
  });
});
