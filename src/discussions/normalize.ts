import { createHash } from 'node:crypto';
import type { ReviewDiscussionMessagePayload } from '../api/website-client.js';

export type ReviewThreadStatus = 'active' | 'archived' | 'deleted';

export type DiscordMessageSnapshot = {
  guildId: string;
  parentChannelId: string;
  threadId: string;
  messageId: string;
  author: {
    id: string;
    username: string;
    globalName: string | null;
    nickname: string | null;
    avatarUrl: string;
    isBot: boolean;
  };
  content: string | null;
  createdAt: Date;
  editedAt: Date | null;
  attachments: ReadonlyArray<{
    id: string;
    name: string | null;
    url: string;
    contentType: string | null;
    size: number | null;
  }>;
  embeds: ReadonlyArray<Record<string, unknown>>;
};

export function normalizeMessage(
  snapshot: DiscordMessageSnapshot,
): ReviewDiscussionMessagePayload {
  return {
    guild_id: snapshot.guildId,
    parent_channel_id: snapshot.parentChannelId,
    author: {
      discord_user_id: snapshot.author.id,
      username: snapshot.author.username,
      display_name: snapshot.author.nickname ?? snapshot.author.globalName,
      avatar_url: snapshot.author.avatarUrl,
      is_bot: snapshot.author.isBot,
    },
    content: snapshot.content,
    created_at: snapshot.createdAt.toISOString(),
    edited_at: snapshot.editedAt?.toISOString() ?? null,
    attachments: snapshot.attachments.map((attachment) => ({
      id: attachment.id,
      filename: attachment.name ?? 'attachment',
      url: attachment.url,
      content_type: attachment.contentType,
      size: attachment.size,
    })),
    embeds: snapshot.embeds.map((embed) => ({ ...embed })),
  };
}

export function isManagedThread(
  thread: { parentId: string | null; guildId: string | null },
  guildId: string,
  managedChannelIds: ReadonlySet<string>,
): boolean {
  return (
    thread.guildId === guildId &&
    thread.parentId !== null &&
    managedChannelIds.has(thread.parentId)
  );
}

export function messageUpsertEventKey(input: {
  messageId: string;
  createdAt: Date;
  editedAt: Date | null;
  payload: ReviewDiscussionMessagePayload;
}): string {
  const version = (input.editedAt ?? input.createdAt).getTime();
  const digest = createHash('sha256')
    .update(JSON.stringify(input.payload))
    .digest('hex')
    .slice(0, 16);
  return `message:upsert:${input.messageId}:${version}:${digest}`;
}

export function messageDeleteEventKey(messageId: string): string {
  return `message:delete:${messageId}`;
}

export function threadStatusEventKey(
  threadId: string,
  status: ReviewThreadStatus,
  eventTimestampMs: number,
): string {
  return `thread:${threadId}:${status}:${eventTimestampMs}`;
}
