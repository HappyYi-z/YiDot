import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { YiDotError } from '@yidot/protocol';
import { OtlpTraceExporter, type SanitizedSpanInput } from '../src/observability/index.js';

interface ReceivedRequest {
  readonly url: string | undefined;
  readonly method: string | undefined;
  readonly auth: string | undefined;
  readonly body: unknown;
}

const activeServers: http.Server[] = [];

async function startMockOtlpServer(
  handler: (req: ReceivedRequest, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: ReceivedRequest[] }> {
  const requests: ReceivedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry: ReceivedRequest = {
        url: req.url,
        method: req.method,
        auth: req.headers.authorization,
        body: raw.length > 0 ? (JSON.parse(raw) as unknown) : null,
      };
      requests.push(entry);
      handler(entry, res);
    });
  });
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  return { url: `http://127.0.0.1:${address.port}/v1/traces`, requests };
}

function makeSpan(overrides: Partial<SanitizedSpanInput> = {}): SanitizedSpanInput {
  return {
    traceId: '0123456789abcdef0123456789abcdef',
    spanId: '0123456789abcdef',
    name: 'turn.dispatch',
    kind: 'internal',
    startTimeUnixNano: '1734680000000000000',
    endTimeUnixNano: '1734680000125000000',
    statusCode: 'ok',
    attributes: {
      'yidot.session_id': 's-1',
      'yidot.engine_kind': 'coding',
      'yidot.queue_wait_ms': 12,
      'yidot.provider_latency_ms': 113,
    },
    ...overrides,
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

describe('L7 OtlpTraceExporter (INV-L7-03..05)', () => {
  it('rejects non-HTTPS non-loopback endpoints and loopback HTTP when not explicitly allowed', () => {
    expect(
      () => new OtlpTraceExporter({ endpoint: 'http://example.com/v1/traces' }),
    ).toThrow(YiDotError);
    expect(
      () => new OtlpTraceExporter({ endpoint: 'http://169.254.169.254/v1/traces' }),
    ).toThrow(YiDotError);
    expect(
      () =>
        new OtlpTraceExporter({
          endpoint: 'http://127.0.0.1:4318/v1/traces',
          allowInsecureLoopback: false,
        }),
    ).toThrow(YiDotError);
  });

  it('sends spec-compliant OTLP/HTTP JSON and rejects non-allowlisted body/prompt fields', async () => {
    const mock = await startMockOtlpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const exporter = new OtlpTraceExporter({
      endpoint: mock.url,
      allowInsecureLoopback: true,
      serviceName: 'yidot-core',
      authHeader: 'Bearer test-key',
    });

    const rejected = exporter.enqueue({
      ...makeSpan(),
      rawPrompt: 'should be rejected',
    } as unknown as SanitizedSpanInput);
    expect(rejected).toBe(false);
    expect(exporter.getMetrics().rejectedSpans).toBe(1);

    const accepted = exporter.enqueue(makeSpan());
    expect(accepted).toBe(true);
    await exporter.flush();
    await exporter.shutdown();

    expect(mock.requests).toHaveLength(1);
    const first = mock.requests[0];
    expect(first?.method).toBe('POST');
    expect(first?.url).toBe('/v1/traces');
    expect(first?.auth).toBe('Bearer test-key');

    const payload = first?.body as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{
            traceId: string;
            spanId: string;
            kind: number;
            startTimeUnixNano: string;
            endTimeUnixNano: string;
            status: { code: number };
            attributes: Array<{ key: string; value: Record<string, unknown> }>;
          }>;
        }>;
      }>;
    };
    const span = payload.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(span?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof span?.kind).toBe('number');
    expect(typeof span?.status.code).toBe('number');
    expect(typeof span?.startTimeUnixNano).toBe('string');
    expect(typeof span?.endTimeUnixNano).toBe('string');

    const queueWaitAttr = span?.attributes.find((a) => a.key === 'yidot.queue_wait_ms');
    expect(queueWaitAttr?.value).toEqual({ intValue: '12' });
  });

  it('drops tail when bounded queue overflows and never throws into caller', async () => {
    const mock = await startMockOtlpServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end('{}');
      }, 60);
    });
    const exporter = new OtlpTraceExporter({
      endpoint: mock.url,
      allowInsecureLoopback: true,
      maxQueueSpans: 2,
      maxQueueBytes: 65_536,
    });

    const results = [
      exporter.enqueue(makeSpan({ spanId: '0000000000000001' })),
      exporter.enqueue(makeSpan({ spanId: '0000000000000002' })),
      exporter.enqueue(makeSpan({ spanId: '0000000000000003' })),
      exporter.enqueue(makeSpan({ spanId: '0000000000000004' })),
    ];
    expect(results.filter((v) => !v).length).toBeGreaterThanOrEqual(1);
    expect(exporter.getMetrics().droppedSpans).toBeGreaterThanOrEqual(1);
    await exporter.shutdown();
  });

  it('opens circuit breaker after consecutive failures, recovers via half_open, and enforces timeout', async () => {
    let shouldFail = true;
    const mock = await startMockOtlpServer((_req, res) => {
      if (shouldFail) {
        res.writeHead(503);
        res.end('down');
        return;
      }
      res.writeHead(200);
      res.end('{}');
    });

    let fakeNow = 1_000;
    const exporter = new OtlpTraceExporter({
      endpoint: mock.url,
      allowInsecureLoopback: true,
      failureThreshold: 2,
      cooldownMs: 5_000,
      timeoutMs: 250,
      now: () => fakeNow,
    });

    expect(exporter.enqueue(makeSpan({ spanId: '0000000000000011' }))).toBe(true);
    await exporter.flush();
    expect(exporter.enqueue(makeSpan({ spanId: '0000000000000012' }))).toBe(true);
    await exporter.flush();
    expect(exporter.getMetrics().circuitState).toBe('open');

    // Dropped while circuit is open
    expect(exporter.enqueue(makeSpan({ spanId: '0000000000000013' }))).toBe(false);
    expect(exporter.getMetrics().droppedSpans).toBeGreaterThanOrEqual(1);

    // Advance past cooldown -> half_open probe succeeds -> closed
    shouldFail = false;
    fakeNow += 5_500;
    expect(exporter.enqueue(makeSpan({ spanId: '0000000000000014' }))).toBe(true);
    await exporter.flush();
    expect(exporter.getMetrics().circuitState).toBe('closed');
    expect(exporter.getMetrics().exportedSpans).toBe(1);
    await exporter.shutdown();

    // Timeout enforcement test
    const slowMock = await startMockOtlpServer((_req, res) => {
      const t = setTimeout(() => {
        res.writeHead(200);
        res.end('{}');
      }, 400);
      t.unref();
    });
    const slowExporter = new OtlpTraceExporter({
      endpoint: slowMock.url,
      allowInsecureLoopback: true,
      timeoutMs: 50,
      failureThreshold: 1,
    });
    slowExporter.enqueue(makeSpan({ spanId: '0000000000000015' }));
    await slowExporter.flush();
    expect(slowExporter.getMetrics().timedOutBatches).toBe(1);
    expect(slowExporter.getMetrics().circuitState).toBe('open');
    await slowExporter.shutdown();
  });
});
