import { describe, expect, it } from 'vitest';

type OwnerSlot = 'none' | 'p1' | 'p2';
type SessionPhase = 'closed' | 'unverified' | 'activated' | 'stop_only' | 'blocked';
type HarnessScheduling = 'closed' | 'paused' | 'running';
type ReceiptState = 'none' | 'admitted' | 'submitted' | 'completed' | 'failed';
type ApprovalState = 'pending' | 'approved' | 'dispatching' | 'completed' | 'uncertain' | 'denied';
type GoalState = 'active' | 'paused' | 'completed' | 'cancelled' | 'failed';

interface AbstractState {
  readonly owner: OwnerSlot;
  readonly phase: SessionPhase;
  readonly scheduling: HarnessScheduling;
  readonly dbFence: number;
  readonly ownerFence: number;
  readonly receipt: ReceiptState;
  readonly approval: ApprovalState;
  readonly approvalFence: number;
  readonly goal: GoalState;
  readonly goalLeaseHeld: boolean;
}

const TERMINAL_APPROVALS = new Set<ApprovalState>(['completed', 'uncertain', 'denied']);
const TERMINAL_GOALS = new Set<GoalState>(['completed', 'cancelled', 'failed']);
const MAX_FENCE = 2;

function encode(s: AbstractState): string {
  return [
    s.owner,
    s.phase,
    s.scheduling,
    s.dbFence,
    s.ownerFence,
    s.receipt,
    s.approval,
    s.approvalFence,
    s.goal,
    s.goalLeaseHeld ? 1 : 0,
  ].join('|');
}

function checkInvariants(prev: AbstractState | null, next: AbstractState): string | null {
  // INV-OWN-1: Open handle must have an owner matching dbFence
  if (next.phase !== 'closed') {
    if (next.owner === 'none') return 'INV-OWN-1: non-closed session without owner';
    if (next.ownerFence !== next.dbFence) return 'INV-OWN-1: active handle fence != dbFence';
  }
  // INV-L5-02: Unverified or Blocked session MUST NEVER have running scheduler
  if ((next.phase === 'unverified' || next.phase === 'blocked') && next.scheduling === 'running') {
    return `INV-L5-02: scheduling running while phase=${next.phase}`;
  }
  // INV-L5-04: Activated Goal session requires active Goal Lease
  if (next.phase === 'activated' && next.goal === 'active' && !next.goalLeaseHeld) {
    return 'INV-L5-04: activated active Goal session without Scheduler Lease';
  }
  // Monotonic fence_epoch
  if (prev !== null && next.dbFence < prev.dbFence) {
    return 'INV-FENCE: dbFence decreased';
  }
  // INV-L6-06: Terminal approvals immutable & no pending -> dispatching jump
  if (prev !== null) {
    if (TERMINAL_APPROVALS.has(prev.approval) && next.approval !== prev.approval) {
      return `INV-L6-06: approval left terminal state ${prev.approval} -> ${next.approval}`;
    }
    if (prev.approval === 'pending' && next.approval === 'dispatching') {
      return 'INV-L6-05: illegal pending -> dispatching jump';
    }
    if (
      prev.approval === 'approved' &&
      next.approval === 'dispatching' &&
      next.approvalFence !== next.dbFence
    ) {
      return 'INV-L6-05: stale fence claimed dispatch';
    }
    // INV-L5-07: Terminal goals immutable
    if (TERMINAL_GOALS.has(prev.goal) && next.goal !== prev.goal) {
      return `INV-L5-07: goal left terminal state ${prev.goal} -> ${next.goal}`;
    }
  }
  return null;
}

function nextStates(s: AbstractState): AbstractState[] {
  const out: AbstractState[] = [];

  // 1. Open from closed (acquires lock + bumps fence_epoch, starts paused)
  if (s.phase === 'closed' && s.dbFence < MAX_FENCE) {
    const nextFence = s.dbFence + 1;
    for (const candidate of ['p1', 'p2'] as const) {
      for (const leaseHeld of [false, true]) {
        out.push({
          ...s,
          owner: candidate,
          phase: 'unverified',
          scheduling: 'paused',
          dbFence: nextFence,
          ownerFence: nextFence,
          goalLeaseHeld: leaseHeld,
        });
      }
      // Stop-Only open (INV-L6-08)
      out.push({
        ...s,
        owner: candidate,
        phase: 'stop_only',
        scheduling: 'paused',
        dbFence: nextFence,
        ownerFence: nextFence,
        goalLeaseHeld: false,
      });
    }
  }

  // 2. Verify & Activate from unverified (reconciles stale dispatching approval -> uncertain!)
  if (s.phase === 'unverified') {
    const reconciledApproval: ApprovalState =
      s.approval === 'dispatching' && s.approvalFence < s.dbFence ? 'uncertain' : s.approval;
    const reconciledReceipt: ReceiptState = s.receipt === 'admitted' ? 'submitted' : s.receipt;

    // Can activate ONLY if goal is not active OR goalLeaseHeld is true
    if (s.goal !== 'active' || s.goalLeaseHeld) {
      out.push({
        ...s,
        phase: 'activated',
        scheduling: 'running',
        approval: reconciledApproval,
        receipt: reconciledReceipt,
      });
    }
    // Can transition to blocked on skew/drift/revocation/missing lease
    out.push({
      ...s,
      phase: 'blocked',
      scheduling: 'paused',
      approval: reconciledApproval,
    });
  }

  // 3. Activated operations
  if (s.phase === 'activated') {
    // Input receipt progression
    if (s.receipt === 'none') {
      out.push({ ...s, receipt: 'admitted' });
    } else if (s.receipt === 'admitted') {
      out.push({ ...s, receipt: 'submitted' }, { ...s, receipt: 'failed' });
    } else if (s.receipt === 'submitted') {
      out.push({ ...s, receipt: 'completed' }, { ...s, receipt: 'failed' });
    }

    // Approval state machine
    if (s.approval === 'pending') {
      out.push({ ...s, approval: 'approved' }, { ...s, approval: 'denied' });
    } else if (s.approval === 'approved') {
      out.push(
        { ...s, approval: 'dispatching', approvalFence: s.ownerFence },
        { ...s, approval: 'denied' },
      );
    } else if (s.approval === 'dispatching') {
      out.push({ ...s, approval: 'completed' }, { ...s, approval: 'uncertain' });
    }

    // Goal state machine
    if (s.goal === 'active') {
      out.push(
        { ...s, goal: 'paused' },
        { ...s, goal: 'completed' },
        { ...s, goal: 'failed' },
      );
    } else if (s.goal === 'paused') {
      out.push(
        { ...s, goal: 'cancelled' },
        { ...s, goal: 'completed' },
        ...(s.goalLeaseHeld ? [{ ...s, goal: 'active' as const }] : []),
      );
    }
  }

  // 4. Clean close / SIGKILL crash from any non-closed phase (releases lock, resets scheduling)
  if (s.phase !== 'closed') {
    out.push({
      ...s,
      owner: 'none',
      phase: 'closed',
      scheduling: 'closed',
      ownerFence: 0,
      goalLeaseHeld: false,
    });
  }

  return out;
}

describe('Suite 3: Exhaustive finite state-machine BFS invariant checker', () => {
  it('explores the entire reachable L5 state graph with 0 invariant violations and 0 unrecoverable deadlocks', () => {
    const initial: AbstractState = {
      owner: 'none',
      phase: 'closed',
      scheduling: 'closed',
      dbFence: 0,
      ownerFence: 0,
      receipt: 'none',
      approval: 'pending',
      approvalFence: 0,
      goal: 'active',
      goalLeaseHeld: false,
    };

    const visited = new Map<string, AbstractState>();
    const queue: AbstractState[] = [initial];
    visited.set(encode(initial), initial);

    let edgesEvaluated = 0;
    const violations: string[] = [];
    let nonClosedStatesWithoutCloseEdge = 0;

    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;

      const children = nextStates(current);
      if (current.phase !== 'closed' && !children.some((c) => c.phase === 'closed')) {
        nonClosedStatesWithoutCloseEdge += 1;
      }

      for (const next of children) {
        edgesEvaluated += 1;
        const err = checkInvariants(current, next);
        if (err !== null) {
          violations.push(`${encode(current)} -> ${encode(next)}: ${err}`);
          continue;
        }
        const key = encode(next);
        if (!visited.has(key)) {
          visited.set(key, next);
          queue.push(next);
        }
      }
    }

    expect(visited.size).toBeGreaterThan(500);
    expect(edgesEvaluated).toBeGreaterThan(2000);
    expect(violations).toEqual([]);
    expect(nonClosedStatesWithoutCloseEdge).toBe(0);
  });
});
