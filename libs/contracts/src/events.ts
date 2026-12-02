/**
 * Integration events and static routing (which consumer groups receive which events).
 * Static routing means an event published while a consumer is down is still delivered when it returns.
 */
import type { ChannelKey } from './channels';

export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  workspaceId: string | null;
  occurredAt: string;
  source: string;
  correlationId?: string;
  payload: T;
}

export const EVENT_TYPES = [
  'workspace.created',
  'workspace.updated',
  'profile.updated',
  'channel.connected',
  'channel.disconnected',
  'post.publish-requested',
  'post.channel-result',
  'post.published',
  'comment.reply-sent',
  'audit.recorded'
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const CONSUMER_GROUPS = ['identity', 'channels', 'content', 'publishing', 'engagement', 'analytics'] as const;
export type ConsumerGroup = (typeof CONSUMER_GROUPS)[number];

export const ROUTES: Record<EventType, ConsumerGroup[]> = {
  'workspace.created': ['content', 'engagement', 'analytics', 'channels'],
  'workspace.updated': ['content', 'engagement', 'analytics'],
  'profile.updated': ['engagement'],
  'channel.connected': ['content', 'analytics'],
  'channel.disconnected': ['content', 'analytics'],
  'post.publish-requested': ['publishing'],
  'post.channel-result': ['content'],
  'post.published': ['engagement', 'analytics'],
  'comment.reply-sent': ['analytics'],
  'audit.recorded': ['identity']
};

export interface WorkspaceCreatedPayload { workspaceId: string; name: string; industry: string; customerType: string; timezone: string; currency: string; languages: string[]; approvalRequired: boolean; extraIntents?: { key: string; label: string; lead?: boolean; keywords: string[] }[] }
export interface ProfileUpdatedPayload { workspaceId: string; fields: Record<string, string>; confirmed: Record<string, boolean> }
export interface PublishRequestedPayload { postId: string; category: string; channels: { channel: ChannelKey; accountId: string; caption: string; title: string; media: unknown[] }[] }
export interface ChannelResultPayload { postId: string; channel: ChannelKey; state: 'published' | 'failed' | 'cancelled'; platformPostId?: string; error?: string; at: string; attempts: number }
export interface PostPublishedPayload { postId: string; title: string; category: string; channel: ChannelKey; accountId: string; platformPostId: string; publishedAt: string }
export interface AuditPayload { actorId: string; actorName?: string; action: string; target: string; detail?: string }
