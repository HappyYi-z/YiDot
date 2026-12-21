import type {
  ApprovalId,
  ApprovalView,
  AuthMeResponse,
  CapabilityPreviewView,
  ContextBudgetAssessment,
  DotId,
  DotSummary,
  DurableQueueView,
  GoalSummary,
  MemoryItem,
  MemoryKind,
  PersistedMessage,
  ProviderSummary,
  RoomMessageView,
  RoomSummary,
  ScheduleSummary,
  SessionId,
  SessionSummary,
  UsageSummaryResponse,
  WorkspaceSummary,
} from '@yidot/protocol';

export type AuthState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'authenticated'; readonly user: AuthMeResponse };

export type PrimaryRoute = 'conversation' | 'rooms' | 'work' | 'memory' | 'settings';

export type SyncState =
  | { readonly phase: 'disconnected' }
  | { readonly phase: 'connecting' }
  | { readonly phase: 'syncing_snapshot' }
  | { readonly phase: 'live'; readonly latestSeq: number }
  | { readonly phase: 'reconnecting'; readonly attempt: number };

export type SecondarySurface =
  | { readonly kind: 'none' }
  | { readonly kind: 'approval'; readonly approvalId: ApprovalId | null }
  | { readonly kind: 'context_budget' }
  | { readonly kind: 'queue_control' }
  | { readonly kind: 'tool_trace' };

export type ComposerDraft =
  | { readonly status: 'idle'; readonly text: string }
  | { readonly status: 'submitting'; readonly text: string; readonly requestId: string }
  | { readonly status: 'failed'; readonly text: string; readonly requestId: string; readonly userMessage: string };

export interface MemoryConflictState {
  readonly memoryId: string;
  readonly localTitle: string;
  readonly localContent: string;
  readonly localKind: MemoryKind;
  readonly serverItem: MemoryItem;
}

export interface ToolTraceItem {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly status: 'running' | 'completed' | 'error';
  readonly turnId: string;
}

export interface StreamingTurnBuffer {
  readonly turnId: string;
  readonly text: string;
  readonly thinking: string;
  readonly statusText: string | null;
}

export interface AppNotice {
  readonly tone: 'info' | 'error';
  readonly text: string;
}

export interface WebAppState {
  readonly auth: AuthState;
  readonly authError: string | null;
  readonly route: PrimaryRoute;
  readonly sync: SyncState;
  readonly isOnline: boolean;
  readonly secondarySurface: SecondarySurface;
  readonly notice: AppNotice | null;
  readonly workspaces: readonly WorkspaceSummary[];
  readonly homeWorkspaceId: WorkspaceSummary['workspaceId'] | null;
  readonly dots: readonly DotSummary[];
  readonly activeDotId: DotId | null;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: SessionId | null;
  readonly messages: readonly PersistedMessage[];
  readonly approvals: readonly ApprovalView[];
  readonly preview: CapabilityPreviewView | null;
  readonly budget: ContextBudgetAssessment | null;
  readonly durableQueue: DurableQueueView | null;
  readonly streaming: StreamingTurnBuffer | null;
  readonly toolTrace: readonly ToolTraceItem[];
  readonly draft: ComposerDraft;
  readonly memoryItems: readonly MemoryItem[];
  readonly memoryConflict: MemoryConflictState | null;
  readonly goals: readonly GoalSummary[];
  readonly schedules: readonly ScheduleSummary[];
  readonly rooms: readonly RoomSummary[];
  readonly activeRoomId: RoomSummary['roomId'] | null;
  readonly roomMessages: readonly RoomMessageView[];
  readonly providers: readonly ProviderSummary[];
  readonly usage: UsageSummaryResponse | null;
}
