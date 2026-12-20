import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import {
  parseInputId,
  type DurableTaskToken,
  type FenceEpoch,
  type RequestId,
  type SessionId,
  type WorkspaceId,
} from '@yidot/protocol';
import {
  defineZodTool,
  type ActivatedDurableSession,
  type BlockedDurableSession,
  type QueueControlCommand,
  type StopOnlyDurableSession,
  type UnverifiedDurableSession,
} from '../src/index.js';

/**
 * Compile-time negative type assertions enforced by `tsc --noEmit -p packages/runtime-durable/tsconfig.tests.json`.
 * Removing ANY `@ts-expect-error` below turns CI red.
 */
function assertUnverifiedCannotActivateOrSubmit(
  unverified: UnverifiedDurableSession,
  reqId: RequestId,
  taskId: DurableTaskToken,
): void {
  // @ts-expect-error INV-L5-02: Unverified handle MUST NOT expose submitInput
  void unverified.submitInput({ requestId: reqId, content: 'forbidden' });

  // @ts-expect-error INV-L5-02: Unverified handle MUST NOT expose applyQueueControl
  void unverified.applyQueueControl;

  // @ts-expect-error INV-L5-02: Unverified handle MUST NOT expose abortTask
  void unverified.abortTask(taskId);

  // @ts-expect-error INV-L5-02: Unverified handle MUST NOT expose abortConversation
  void unverified.abortConversation();

  // @ts-expect-error INV-L5-02: Unverified handle MUST NOT expose watchEvents
  void unverified.watchEvents;
}

function assertStopOnlyHasZeroReadOrExecutionSurface(
  stopOnly: StopOnlyDurableSession,
  reqId: RequestId,
): void {
  // @ts-expect-error INV-L6-08: StopOnly handle MUST NOT submit inputs
  void stopOnly.submitInput({ requestId: reqId, content: 'forbidden' });

  // @ts-expect-error INV-L6-08: StopOnly handle MUST NOT expose inspect/transcript access
  void stopOnly.inspect;

  // @ts-expect-error INV-L6-08: StopOnly handle MUST NOT expose watchEvents
  void stopOnly.watchEvents;
}

function assertBlockedCannotActivateOrSubmit(
  blocked: BlockedDurableSession,
  reqId: RequestId,
): void {
  // @ts-expect-error INV-L5-03: Blocked handle MUST NOT expose submitInput
  void blocked.submitInput({ requestId: reqId, content: 'forbidden' });

  // @ts-expect-error INV-L5-03: Blocked handle MUST NOT expose verifyAndActivate
  void blocked.verifyAndActivate;
}

function assertBrandedPrimitivesCannotBeConfused(
  acceptSession: (id: SessionId) => void,
  acceptEpoch: (epoch: FenceEpoch) => void,
  acceptTask: (token: DurableTaskToken) => void,
  workspaceId: WorkspaceId,
): void {
  // @ts-expect-error WorkspaceId is not assignable to SessionId
  acceptSession(workspaceId);

  // @ts-expect-error Raw number is not assignable to FenceEpoch
  acceptEpoch(1);

  // @ts-expect-error Raw number is not assignable to DurableTaskToken
  acceptTask(42);
}

function assertExhaustiveQueueCommand(cmd: QueueControlCommand): string {
  switch (cmd.kind) {
    case 'edit':
      return cmd.newContent;
    case 'cancel':
      return cmd.targetInputId;
    case 'steer':
      return cmd.targetInputId;
    case 'reorder':
      return cmd.orderedInputIds[0];
    case 'abort_task':
      return String(cmd.taskId);
  }
}

describe('Suite 2: Compile-time typestate & branded primitive guarantees', () => {
  it('enforces asymmetric handle capabilities and Zod tool inference at compile time', () => {
    expectTypeOf<UnverifiedDurableSession['phase']>().toEqualTypeOf<'unverified'>();
    expectTypeOf<ActivatedDurableSession['phase']>().toEqualTypeOf<'activated'>();
    expectTypeOf<StopOnlyDurableSession['phase']>().toEqualTypeOf<'stop_only'>();
    expectTypeOf<BlockedDurableSession['phase']>().toEqualTypeOf<'blocked'>();

    const ArgsSchema = z
      .object({
        inputId: z.string().min(1),
        retries: z.number().int().nonnegative(),
      })
      .strict();

    const tool = defineZodTool({
      name: 'typed_probe',
      description: 'Verifies Zod arg inference',
      parameters: ArgsSchema,
      execute(args) {
        expectTypeOf(args).toEqualTypeOf<{ inputId: string; retries: number }>();
        return Promise.resolve({ output: [{ type: 'text', text: args.inputId }] });
      },
    });

    expect(tool.replay).toBe('unsafe');
    expect(typeof assertUnverifiedCannotActivateOrSubmit).toBe('function');
    expect(typeof assertStopOnlyHasZeroReadOrExecutionSurface).toBe('function');
    expect(typeof assertBlockedCannotActivateOrSubmit).toBe('function');
    expect(typeof assertBrandedPrimitivesCannotBeConfused).toBe('function');
    expect(
      assertExhaustiveQueueCommand({ kind: 'cancel', targetInputId: parseInputId('in_1') }),
    ).toBe('in_1');
  });
});
