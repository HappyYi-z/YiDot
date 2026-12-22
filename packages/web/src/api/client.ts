import {
  ApiErrorBodySchema,
  ApprovalDecisionResponseSchema,
  ApprovalListResponseSchema,
  AuthMeResponseSchema,
  CreateSessionResponseSchema,
  DeletedMemoryResponseSchema,
  DotListResponseSchema,
  DotSummarySchema,
  DotVersionsResponseSchema,
  GoalListResponseSchema,
  GoalSummarySchema,
  HandoffViewSchema,
  LoginResponseSchema,
  MemoryItemSchema,
  MemoryListResponseSchema,
  MemorySearchResponseSchema,
  OkResponseSchema,
  ProviderListResponseSchema,
  ProviderSummarySchema,
  QueueControlCommandWireSchema,
  QueueControlResponseSchema,
  RegisterResponseSchema,
  RoomListResponseSchema,
  RoomMessageListResponseSchema,
  RoomMessageViewSchema,
  RoomSummarySchema,
  ScheduleListResponseSchema,
  ScheduleRunListResponseSchema,
  ScheduleSummarySchema,
  SessionListResponseSchema,
  SessionSnapshotResponseSchema,
  SingleTurnResponseSchema,
  StopSessionResponseSchema,
  UsageSummaryResponseSchema,
  WorkspaceListResponseSchema,
  WorkspaceSummarySchema,
  type ApprovalDecisionResponse,
  type ApprovalListResponse,
  type AuthMeResponse,
  type CreateSessionResponse,
  type DotListResponse,
  type DotPolicyView,
  type DotPromptsView,
  type DotSummary,
  type DotVersionsResponse,
  type GoalListResponse,
  type GoalSummary,
  type HandoffView,
  type LoginResponse,
  type MemoryItem,
  type MemoryKind,
  type MemoryListResponse,
  type MemorySearchResponse,
  type ProviderApiKind,
  type ProviderListResponse,
  type ProviderSummary,
  type QueueControlResponse,
  type RegisterResponse,
  type RoomListResponse,
  type RoomMessageListResponse,
  type RoomMessageView,
  type RoomSummary,
  type ScheduleListResponse,
  type ScheduleRunListResponse,
  type ScheduleSummary,
  type SessionListResponse,
  type SessionSnapshotResponse,
  type SingleTurnResponse,
  type StopSessionResponse,
  type UsageSummaryResponse,
  type WorkspaceListResponse,
  type WorkspaceSummary,
} from '@yidot/protocol';
import { z } from 'zod';

export type QueueControlWireInput = z.infer<typeof QueueControlCommandWireSchema>;

export class YiDotApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly userMessage: string;

  constructor(status: number, code: string, userMessage: string) {
    super(userMessage);
    this.name = 'YiDotApiError';
    this.status = status;
    this.code = code;
    this.userMessage = userMessage;
  }
}

export function isConflictError(error: unknown, expectedCode?: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = 'status' in error ? error.status : undefined;
  if (status !== 409) return false;
  if (expectedCode === undefined) return true;
  const code = 'code' in error ? error.code : undefined;
  return code === expectedCode;
}

export function extractUserErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof YiDotApiError) return error.userMessage;
  if (typeof error === 'object' && error !== null && 'userMessage' in error && typeof error.userMessage === 'string') {
    return error.userMessage;
  }
  return fallback;
}

function humanizeError(status: number, code: string): string {
  switch (code) {
    case 'UNAUTHORIZED': return 'Please sign in to continue.';
    case 'FORBIDDEN': return 'You do not have permission for this action.';
    case 'NOT_FOUND': return 'The requested item was not found.';
    case 'APPROVAL_DIGEST_MISMATCH': return 'Approval details changed on the server. Refreshed for review.';
    case 'APPROVAL_EXPIRED': return 'This approval expired before your decision was recorded.';
    case 'REVISION_CONFLICT': return 'This item was updated elsewhere. Your draft has been kept.';
    case 'IDEMPOTENCY_CONFLICT': return 'This request ID was already used for different content.';
    case 'QUEUE_DIGEST_MISMATCH': return 'Pending queue changed. Refresh before retrying.';
    case 'PROVIDER_ERROR': return 'The model provider returned an error. Please try again.';
    case 'PROVIDER_TIMEOUT': return 'The model provider timed out. Please try again.';
    case 'TURN_ABORTED': return 'This request was stopped before completion.';
    case 'TOOL_NOT_ALLOWED': return 'The requested tool is not permitted for this session.';
    case 'TOOL_EXECUTION_FAILED': return 'A tool failed while executing this request.';
    case 'MAX_STEPS_EXCEEDED': return 'Reached the maximum number of tool steps before finishing.';
    case 'VALIDATION_FAILED': return 'Please check the input fields and try again.';
    case 'PROTOCOL_MISMATCH': return 'Received an unexpected response from the server.';
    default: return status >= 500 ? 'The server encountered an error. Please try again.' : 'Request could not be completed.';
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClient {
  getMe(): Promise<AuthMeResponse>;
  register(body: { username: string; displayName: string; password: string }): Promise<RegisterResponse>;
  login(body: { username: string; password: string }): Promise<LoginResponse>;
  logout(): Promise<{ ok: boolean }>;
  listWorkspaces(): Promise<WorkspaceListResponse>;
  createWorkspace(body: { name: string; dotId?: string }): Promise<WorkspaceSummary>;
  patchWorkspace(workspaceId: string, body: { name?: string; dotId?: string }): Promise<{ workspaceId: string; updated: boolean }>;
  listSessions(workspaceId: string): Promise<SessionListResponse>;
  createSession(workspaceId: string, body: { title: string; engineKind?: 'coding' | 'durable' }): Promise<CreateSessionResponse>;
  getSessionSnapshot(sessionId: string): Promise<SessionSnapshotResponse>;
  sendMessage(sessionId: string, body: { content: string; requestId: string }): Promise<SingleTurnResponse>;
  stopSession(sessionId: string): Promise<StopSessionResponse>;
  listApprovals(sessionId: string): Promise<ApprovalListResponse>;
  decideApproval(approvalId: string, body: { requestId: string; parametersDigest: string; decision: 'approve' | 'deny' }): Promise<ApprovalDecisionResponse>;
  applyQueueControl(sessionId: string, body: { requestId: string; expectedQueueDigest: string; command: QueueControlWireInput }): Promise<QueueControlResponse>;
  listDots(): Promise<DotListResponse>;
  patchDot(dotId: string, body: { displayName?: string; prompts?: DotPromptsView; policy?: DotPolicyView }): Promise<DotSummary>;
  listDotVersions(dotId: string): Promise<DotVersionsResponse>;
  listMemory(workspaceId: string): Promise<MemoryListResponse>;
  searchMemory(workspaceId: string, q: string): Promise<MemorySearchResponse>;
  createMemory(workspaceId: string, body: { kind: MemoryKind; title: string; content: string }): Promise<MemoryItem>;
  patchMemory(workspaceId: string, memoryId: string, body: { expectedRevision: number; kind?: MemoryKind; title?: string; content?: string }): Promise<MemoryItem>;
  deleteMemory(workspaceId: string, memoryId: string, expectedRevision: number): Promise<{ deleted: boolean; memoryId: string }>;
  listSchedules(): Promise<ScheduleListResponse>;
  createSchedule(body: { workspaceId: string; sessionId?: string | null; kind: 'cron' | 'interval' | 'once'; spec: string; prompt: string }): Promise<ScheduleSummary>;
  listScheduleRuns(scheduleId: string): Promise<ScheduleRunListResponse>;
  listGoals(): Promise<GoalListResponse>;
  createGoal(body: { workspaceId: string; objective: string; criteria: string[]; budgetMaxRuns: number }): Promise<GoalSummary>;
  pauseGoal(goalId: string, expectedRevision: number): Promise<GoalSummary>;
  cancelGoal(goalId: string, expectedRevision: number): Promise<GoalSummary>;
  listRooms(): Promise<RoomListResponse>;
  createRoom(body: { workspaceId: string; name: string; description?: string }): Promise<RoomSummary>;
  listRoomMessages(roomId: string): Promise<RoomMessageListResponse>;
  postRoomMessage(roomId: string, content: string): Promise<RoomMessageView>;
  createRoomHandoff(roomId: string, body: { targetDotId: string; allowedTools: string[]; maxCalls: number; expiresAt: string }): Promise<HandoffView>;
  listProviders(): Promise<ProviderListResponse>;
  createProvider(body: { name: string; apiKind: ProviderApiKind; baseUrl: string; defaultModel: string; apiKey: string; isDefault: boolean }): Promise<ProviderSummary>;
  getUsageSummary(): Promise<UsageSummaryResponse>;
}

const WorkspaceUpdatedSchema = z.object({ workspaceId: z.string(), updated: z.boolean() });

export function createApiClient(baseUrl = '', fetchImpl?: FetchLike): ApiClient {
  const doFetch: FetchLike = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
    const res = await doFetch(`${baseUrl}${path}`, {
      ...init,
      credentials: 'same-origin',
      headers: {
        ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
    let rawJson: unknown = null;
    try {
      rawJson = await res.json();
    } catch {
      rawJson = null;
    }
    if (!res.ok) {
      const errParsed = ApiErrorBodySchema.safeParse(rawJson);
      const code = errParsed.success ? errParsed.data.code : 'HTTP_ERROR';
      throw new YiDotApiError(res.status, code, humanizeError(res.status, code));
    }
    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      throw new YiDotApiError(res.status, 'PROTOCOL_MISMATCH', humanizeError(res.status, 'PROTOCOL_MISMATCH'));
    }
    return parsed.data;
  }

  const jsonBody = (body: unknown, method = 'POST'): RequestInit => ({ method, body: JSON.stringify(body) });
  const enc = (v: string): string => encodeURIComponent(v);

  return {
    getMe: () => request('/api/auth/me', AuthMeResponseSchema),
    register: (body) => request('/api/auth/register', RegisterResponseSchema, jsonBody(body)),
    login: (body) => request('/api/auth/login', LoginResponseSchema, jsonBody(body)),
    logout: () => request('/api/auth/logout', OkResponseSchema, { method: 'POST' }),
    listWorkspaces: () => request('/api/workspaces', WorkspaceListResponseSchema),
    createWorkspace: (body) => request('/api/workspaces', WorkspaceSummarySchema, jsonBody(body)),
    patchWorkspace: (wsId, body) => request(`/api/workspaces/${enc(wsId)}`, WorkspaceUpdatedSchema, jsonBody(body, 'PATCH')),
    listSessions: (wsId) => request(`/api/workspaces/${enc(wsId)}/sessions`, SessionListResponseSchema),
    createSession: (wsId, body) => request(`/api/workspaces/${enc(wsId)}/sessions`, CreateSessionResponseSchema, jsonBody(body)),
    getSessionSnapshot: (sid) => request(`/api/sessions/${enc(sid)}/snapshot`, SessionSnapshotResponseSchema),
    sendMessage: (sid, body) => request(`/api/sessions/${enc(sid)}/messages`, SingleTurnResponseSchema, jsonBody(body)),
    stopSession: (sid) => request(`/api/sessions/${enc(sid)}/stop`, StopSessionResponseSchema, { method: 'POST' }),
    listApprovals: (sid) => request(`/api/sessions/${enc(sid)}/approvals`, ApprovalListResponseSchema),
    decideApproval: (aprId, body) => request(`/api/approvals/${enc(aprId)}/decision`, ApprovalDecisionResponseSchema, jsonBody(body)),
    applyQueueControl: (sid, body) => request(`/api/sessions/${enc(sid)}/queue-control`, QueueControlResponseSchema, jsonBody(body)),
    listDots: () => request('/api/dots', DotListResponseSchema),
    patchDot: (dotId, body) => request(`/api/dots/${enc(dotId)}`, DotSummarySchema, jsonBody(body, 'PATCH')),
    listDotVersions: (dotId) => request(`/api/dots/${enc(dotId)}/versions`, DotVersionsResponseSchema),
    listMemory: (wsId) => request(`/api/workspaces/${enc(wsId)}/memory`, MemoryListResponseSchema),
    searchMemory: (wsId, q) => request(`/api/workspaces/${enc(wsId)}/memory/search?q=${enc(q)}`, MemorySearchResponseSchema),
    createMemory: (wsId, body) => request(`/api/workspaces/${enc(wsId)}/memory`, MemoryItemSchema, jsonBody(body)),
    patchMemory: (wsId, memId, body) => request(`/api/workspaces/${enc(wsId)}/memory/${enc(memId)}`, MemoryItemSchema, jsonBody(body, 'PATCH')),
    deleteMemory: (wsId, memId, rev) => request(`/api/workspaces/${enc(wsId)}/memory/${enc(memId)}?expectedRevision=${rev}`, DeletedMemoryResponseSchema, { method: 'DELETE' }),
    listSchedules: () => request('/api/schedules', ScheduleListResponseSchema),
    createSchedule: (body) => request('/api/schedules', ScheduleSummarySchema, jsonBody(body)),
    listScheduleRuns: (id) => request(`/api/schedules/${enc(id)}/runs`, ScheduleRunListResponseSchema),
    listGoals: () => request('/api/goals', GoalListResponseSchema),
    createGoal: (body) => request('/api/goals', GoalSummarySchema, jsonBody(body)),
    pauseGoal: (id, expectedRevision) => request(`/api/goals/${enc(id)}/pause`, GoalSummarySchema, jsonBody({ expectedRevision })),
    cancelGoal: (id, expectedRevision) => request(`/api/goals/${enc(id)}/cancel`, GoalSummarySchema, jsonBody({ expectedRevision })),
    listRooms: () => request('/api/rooms', RoomListResponseSchema),
    createRoom: (body) => request('/api/rooms', RoomSummarySchema, jsonBody(body)),
    listRoomMessages: (id) => request(`/api/rooms/${enc(id)}/messages`, RoomMessageListResponseSchema),
    postRoomMessage: (id, content) => request(`/api/rooms/${enc(id)}/messages`, RoomMessageViewSchema, jsonBody({ content })),
    createRoomHandoff: (id, body) => request(`/api/rooms/${enc(id)}/handoffs`, HandoffViewSchema, jsonBody(body)),
    listProviders: () => request('/api/admin/providers', ProviderListResponseSchema),
    createProvider: (body) => request('/api/admin/providers', ProviderSummarySchema, jsonBody(body)),
    getUsageSummary: () => request('/api/usage/summary', UsageSummaryResponseSchema),
  };
}
