import { z } from 'zod';

export const UserRoleSchema = z.enum(['admin', 'member']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserStatusSchema = z.enum(['active', 'disabled', 'deleted']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const PermissionSchema = z.enum([
  'manage_system_config',
  'manage_users',
  'manage_invites',
  'view_audit_log',
  'manage_workspace_env',
]);
export type Permission = z.infer<typeof PermissionSchema>;

export const EngineKindSchema = z.enum(['coding', 'durable']);
export type EngineKind = z.infer<typeof EngineKindSchema>;

export const ExecutionModeSchema = z.enum(['container', 'host']);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const InteractionModeSchema = z.enum(['assistant', 'proactive']);
export type InteractionMode = z.infer<typeof InteractionModeSchema>;

export const SessionRuntimeStateSchema = z.enum(['provisioning', 'ready', 'blocked']);
export type SessionRuntimeState = z.infer<typeof SessionRuntimeStateSchema>;

export const PricingStatusSchema = z.enum(['priced', 'unpriced']);
export type PricingStatus = z.infer<typeof PricingStatusSchema>;

export const ProviderApiKindSchema = z.enum(['anthropic-messages', 'openai-completions']);
export type ProviderApiKind = z.infer<typeof ProviderApiKindSchema>;

export const ChannelActivationModeSchema = z.enum(['always', 'when_mentioned', 'disabled']);
export type ChannelActivationMode = z.infer<typeof ChannelActivationModeSchema>;

export const ChannelAudienceModeSchema = z.enum(['everyone', 'owner_only']);
export type ChannelAudienceMode = z.infer<typeof ChannelAudienceModeSchema>;

export const ChannelRoutingModeSchema = z.enum(['single_session', 'thread_map']);
export type ChannelRoutingMode = z.infer<typeof ChannelRoutingModeSchema>;
