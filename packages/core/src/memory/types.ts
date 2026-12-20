import {
  type MemoryItem,
  type MemoryKind,
  type MemoryProvenance,
  type UtcIsoTimestamp,
  type WorkspaceId,
} from '@yidot/protocol';
import { z } from 'zod';

export interface MemoryCreateInput {
  readonly kind: MemoryKind;
  readonly title: string;
  readonly content: string;
  readonly canonicalKey?: string | null;
  readonly importance?: number;
  readonly confidence?: number;
  readonly validFrom?: UtcIsoTimestamp | null;
  readonly validUntil?: UtcIsoTimestamp | null;
  readonly expiresAt?: UtcIsoTimestamp | null;
  readonly provenance: MemoryProvenance;
}

export interface MemoryUpdateInput {
  readonly expectedRevision: number;
  readonly title?: string;
  readonly content?: string;
  readonly kind?: MemoryKind;
  readonly importance?: number;
  readonly confidence?: number;
  readonly validUntil?: UtcIsoTimestamp | null;
  readonly expiresAt?: UtcIsoTimestamp | null;
  readonly provenance: MemoryProvenance;
}

export interface MemorySearchResult {
  readonly item: MemoryItem;
  readonly rank: number;
  readonly snippet: string;
  readonly matchStrategy: 'fts5_trigram' | 'short_token_like';
}

export const OnboardingStateSchema = z.enum(['pending', 'claimed', 'completed', 'skipped']);
export type OnboardingState = z.infer<typeof OnboardingStateSchema>;

export interface OwnerProfileState {
  readonly workspaceId: WorkspaceId;
  readonly preferredAddress: string | null;
  readonly onboardingState: OnboardingState;
  readonly onboardingRevision: number;
}

export interface TransitionOnboardingInput {
  readonly expectedRevision: number;
  readonly targetState: OnboardingState;
}
