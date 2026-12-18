import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { MessageType, type AnyThreadChannel, type Message } from 'discord.js';
import { afterEach } from 'vitest';
import type { AppConfig } from '../../src/config.js';

export const guildId = '12345678901234567';
export const forumId = '22345678901234567';
export const otherForumId = '32345678901234567';
export const threadId = '42345678901234567';
export const authorId = '52345678901234567';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

export function createDatabasePath(): string {
  const directory = mkdtempSync(join(process.cwd(), '.tmp-review-tests-'));
  directories.push(directory);
  return join(directory, 'review.sqlite');
}

export function reviewConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    DISCORD_GUILD_ID: guildId,
    REVIEW_DISCUSSION_CHANNEL_IDS: [forumId],
    REVIEW_SYNC_MAX_ATTEMPTS: 3,
    QUEUE_RETRY_BASE_MS: 5,
    QUEUE_RETRY_MAX_MS: 20,
    QUEUE_CONCURRENCY: 2,
    QUEUE_POLL_INTERVAL_MS: 5,
    ...overrides,
  } as AppConfig;
}

export function fakeThread(
  overrides: {
    id?: string;
    parentId?: string;
    guildId?: string;
    archived?: boolean;
  } = {},
) {
  return {
    id: overrides.id ?? threadId,
    name: 'Application thread',
    isThread: () => true,
    parentId: overrides.parentId ?? forumId,
    guildId: overrides.guildId ?? guildId,
    archived: overrides.archived ?? false,
    archiveTimestamp: null,
  };
}

export type FakeThread = ReturnType<typeof fakeThread>;

export function fakeMessage(input: {
  id: string;
  thread?: FakeThread;
  content?: string;
  bot?: boolean;
  type?: MessageType;
  createdAt?: Date;
  editedAt?: Date | null;
  embeds?: Array<{ url?: string }>;
}): Message {
  const thread = input.thread ?? fakeThread();
  return {
    id: input.id,
    partial: false,
    channelId: thread.id,
    channel: thread,
    guildId: thread.guildId,
    type: input.type ?? MessageType.Default,
    content: input.content ?? 'hello',
    createdAt: input.createdAt ?? new Date('2026-01-01T10:00:00.000Z'),
    editedAt: input.editedAt ?? null,
    author: {
      id: authorId,
      username: 'builder',
      globalName: 'Builder Global',
      bot: input.bot ?? false,
      displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
    },
    member: { nickname: 'Builder Nick' },
    attachments: new Map(),
    embeds: (input.embeds ?? []).map((embed) => ({
      url: embed.url,
      toJSON: () => ({ url: embed.url, title: 'Application' }),
    })),
  } as unknown as Message;
}

export function fakeThreadChannel(
  overrides: Partial<AnyThreadChannel> & { id: string },
): AnyThreadChannel {
  return {
    ...fakeThread({ id: overrides.id }),
    ...overrides,
  } as unknown as AnyThreadChannel;
}
