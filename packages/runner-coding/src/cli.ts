import {
  RUNNER_FRAME_PREFIX,
  type RunnerToHostFrame,
} from '@yidot/protocol';
import { FrameChannel } from './frame-channel.js';
import { CodingSessionRunner } from './runtime-adapter.js';

/**
 * Capture raw stdout write exclusively for YIDOT_FRAME_V1: NDJSON frames,
 * and redirect all other process.stdout writes to stderr so stray SDK output
 * never corrupts the duplex frame stream.
 */
const rawStdoutWrite = process.stdout.write.bind(process.stdout);

function redirectStdoutToStderr(
  buffer: string | Uint8Array,
  cb?: (err?: Error) => void,
): boolean;
function redirectStdoutToStderr(
  str: string | Uint8Array,
  encoding?: BufferEncoding,
  cb?: (err?: Error) => void,
): boolean;
function redirectStdoutToStderr(
  chunk: string | Uint8Array,
  encodingOrCallback?: BufferEncoding | ((err?: Error) => void),
  callback?: (err?: Error) => void,
): boolean {
  if (typeof encodingOrCallback === 'function') {
    return process.stderr.write(chunk, encodingOrCallback);
  }
  if (encodingOrCallback !== undefined) {
    return process.stderr.write(chunk, encodingOrCallback, callback);
  }
  return process.stderr.write(chunk, callback);
}
process.stdout.write = redirectStdoutToStderr;

function writeFrame(frame: RunnerToHostFrame): void {
  rawStdoutWrite(`${RUNNER_FRAME_PREFIX}${JSON.stringify(frame)}\n`);
}

let runner: CodingSessionRunner | null = null;
const channel = new FrameChannel({
  input: process.stdin,
  send: writeFrame,
  onFrame: (frame) => {
    switch (frame.type) {
      case 'start_run':
        runner?.startRun(frame.envelope);
        break;
      case 'follow_up':
        runner?.followUp(frame.runId, frame.turnId, frame.prompt);
        break;
      case 'steer':
        runner?.steer(frame.runId, frame.prompt);
        break;
      case 'abort_run':
        runner?.abortRun(frame.runId);
        break;
      case 'broker_response':
        break;
      case 'shutdown':
        channel.close();
        process.exit(0);
    }
  },
  onError: (err) => {
    writeFrame({
      type: 'protocol_error',
      code: 'VALIDATION_FAILED',
      message: err.message,
    });
  },
});

runner = new CodingSessionRunner({
  send: writeFrame,
  callBroker: (runId, method, params, signal) => channel.callBroker(runId, method, params, signal),
});

process.once('SIGTERM', () => {
  channel.close();
  process.exit(0);
});
process.once('SIGINT', () => {
  channel.close();
  process.exit(0);
});

writeFrame({ type: 'ready', protocolVersion: 1, pid: process.pid });
