import type {
  DotId,
  ExecutionMode,
  PromptBlockOwner,
  PromptBlockScope,
  SessionId,
  Sha256Hex,
  UtcIsoTimestamp,
} from '@yidot/protocol';

export interface PromptBlockDraft {
  readonly id: string;
  readonly version: number;
  readonly scope: PromptBlockScope;
  readonly owner: PromptBlockOwner;
  readonly required: boolean;
  readonly condition: string;
  readonly text: string;
}

export interface PromptPlanInput {
  readonly targetScope: 'main' | 'subtask';
  readonly blocks: readonly PromptBlockDraft[];
}

export interface ContextBudgetInput {
  readonly startupTokens?: number;
  readonly totalTokens?: number;
  readonly maxTokens?: number;
}

export interface ConfigFingerprintInput {
  readonly dotIdentityHash: Sha256Hex;
  readonly providerId: string;
  readonly modelId: string;
  readonly skillManifestHash: Sha256Hex;
  readonly mcpManifestHash: Sha256Hex;
  readonly executionMode: ExecutionMode;
  readonly autoCompactEnabled: boolean;
}

export interface RunContextSnapshot {
  readonly sessionId: SessionId;
  readonly dotId: DotId;
  readonly dotIdentityHash: Sha256Hex;
  readonly configFingerprint: Sha256Hex;
  readonly promptHash: Sha256Hex;
  readonly skillManifestHash: Sha256Hex;
  readonly mcpManifestHash: Sha256Hex;
  readonly estimatedStartupTokens: number;
  readonly recordedAt: UtcIsoTimestamp;
}

export type CapabilityPreviewFreshness =
  | 'none'
  | 'current'
  | 'stale_profile'
  | 'stale_config';

export interface CapabilityPreviewInput {
  readonly sessionId: SessionId;
  readonly dotId: DotId;
  readonly dotIdentityHash: Sha256Hex;
  readonly configFingerprint: Sha256Hex;
  readonly promptHash: Sha256Hex;
  readonly skillManifestHash: Sha256Hex;
  readonly mcpManifestHash: Sha256Hex;
  readonly estimatedStartupTokens: number;
  readonly latestSnapshot: RunContextSnapshot | undefined;
}

export interface CapabilityPreview {
  readonly sessionId: SessionId;
  readonly dotId: DotId;
  readonly freshness: CapabilityPreviewFreshness;
  readonly expectedDotIdentityHash: Sha256Hex;
  readonly expectedConfigFingerprint: Sha256Hex;
  readonly promptHash: Sha256Hex;
  readonly skillManifestHash: Sha256Hex;
  readonly mcpManifestHash: Sha256Hex;
  readonly estimatedStartupTokens: number;
  readonly lastRunAt: UtcIsoTimestamp | null;
}
