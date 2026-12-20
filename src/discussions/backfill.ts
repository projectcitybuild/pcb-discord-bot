import type { AnyThreadChannel, Message } from 'discord.js';
import type { Logger } from 'pino';
import type { ReviewDiscussionAssociation } from '../api/website-client.js';
import {
  isCapturableDiscordMessage,
  snapshotFromMessage,
} from './discord-snapshot.js';
import {
  matchStarterMessage,
  type BackfillSubject,
} from './application-matching.js';
import type { DrainResult } from './worker.js';
import type { OutboxEventInput } from './outbox.js';
import {
  messageUpsertEventKey,
  normalizeMessage,
  threadStatusEventKey,
} from './normalize.js';

export const BACKFILL_PAGE_SIZE = 100;

export interface BackfillSource {
  listForumThreads(forumChannelId: string): Promise<AnyThreadChannel[]>;
  fetchStarterMessage(thread: AnyThreadChannel): Promise<Message | null>;
  fetchMessagePage(
    thread: AnyThreadChannel,
    before: string | undefined,
  ): Promise<Message[]>;
}

export interface BackfillSink {
  associate(input: ReviewDiscussionAssociation): Promise<void>;
  enqueue(input: OutboxEventInput): 'accepted' | 'duplicate';
  drain(): Promise<DrainResult>;
}

export type ThreadOutcome = {
  threadId: string;
  forumChannelId: string;
  name: string;
  archived: boolean;
  status: 'matched' | 'unmatched' | 'ambiguous' | 'failed';
  applicationId: number | null;
  applicationIds: number[];
  reason: string | null;
  messageCount: number;
  messagesEnqueued: number;
  messagesAlreadyQueued: number;
  error: string | null;
};

export type BackfillReport = {
  generatedAt: string;
  dryRun: boolean;
  totals: {
    threads: number;
    matched: number;
    unmatched: number;
    ambiguous: number;
    failed: number;
    messagesFound: number;
    messagesEnqueued: number;
    messagesAlreadyQueued: number;
    eventsDelivered: number;
    eventsFailed: number;
  };
  threads: ThreadOutcome[];
};

export async function runReviewDiscussionBackfill(input: {
  subject: BackfillSubject;
  guildId: string;
  forumChannelIds: readonly string[];
  dryRun: boolean;
  source: BackfillSource;
  sink: BackfillSink | null;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
}): Promise<BackfillReport> {
  if (!input.dryRun && !input.sink)
    throw new Error('A backfill sink is required unless running a dry run');

  const discovered: Array<{
    forumChannelId: string;
    thread: AnyThreadChannel;
  }> = [];
  const seenThreadIds = new Set<string>();
  for (const forumChannelId of input.forumChannelIds) {
    for (const thread of await input.source.listForumThreads(forumChannelId)) {
      if (seenThreadIds.has(thread.id)) continue;
      seenThreadIds.add(thread.id);
      discovered.push({ forumChannelId, thread });
    }
  }
  input.logger.info(
    {
      subject: input.subject.discussableType,
      threads: discovered.length,
      dryRun: input.dryRun,
    },
    'Review discussion backfill started',
  );

  const threads: ThreadOutcome[] = [];
  for (const [index, { forumChannelId, thread }] of discovered.entries()) {
    const outcome = await processThread({
      ...input,
      forumChannelId,
      thread,
    });
    threads.push(outcome);
    input.logger.info(
      {
        index: index + 1,
        total: discovered.length,
        threadId: outcome.threadId,
        applicationId: outcome.applicationId,
        status: outcome.status,
        messageCount: outcome.messageCount,
        reason: outcome.reason ?? undefined,
        error: outcome.error ?? undefined,
      },
      'Review discussion thread processed',
    );
  }

  const drained =
    !input.dryRun && input.sink
      ? await input.sink.drain()
      : { delivered: 0, failed: 0 };

  return {
    generatedAt: new Date().toISOString(),
    dryRun: input.dryRun,
    totals: {
      threads: threads.length,
      matched: threads.filter((thread) => thread.status === 'matched').length,
      unmatched: threads.filter((thread) => thread.status === 'unmatched')
        .length,
      ambiguous: threads.filter((thread) => thread.status === 'ambiguous')
        .length,
      failed: threads.filter((thread) => thread.status === 'failed').length,
      messagesFound: sum(threads, (thread) => thread.messageCount),
      messagesEnqueued: sum(threads, (thread) => thread.messagesEnqueued),
      messagesAlreadyQueued: sum(
        threads,
        (thread) => thread.messagesAlreadyQueued,
      ),
      eventsDelivered: drained.delivered,
      eventsFailed: drained.failed,
    },
    threads,
  };
}

async function processThread(input: {
  subject: BackfillSubject;
  guildId: string;
  forumChannelId: string;
  thread: AnyThreadChannel;
  dryRun: boolean;
  source: BackfillSource;
  sink: BackfillSink | null;
}): Promise<ThreadOutcome> {
  const { thread, forumChannelId } = input;
  const outcome: ThreadOutcome = {
    threadId: thread.id,
    forumChannelId,
    name: thread.name,
    archived: thread.archived === true,
    status: 'unmatched',
    applicationId: null,
    applicationIds: [],
    reason: null,
    messageCount: 0,
    messagesEnqueued: 0,
    messagesAlreadyQueued: 0,
    error: null,
  };

  try {
    const starter = await input.source.fetchStarterMessage(thread);
    const match = matchStarterMessage(
      starter ? starter.embeds.map((embed) => embed.url) : null,
      input.subject,
    );
    if (match.kind === 'unmatched') {
      outcome.reason = match.reason;
      return outcome;
    }
    if (match.kind === 'ambiguous') {
      outcome.status = 'ambiguous';
      outcome.applicationIds = match.applicationIds;
      outcome.reason = `starter message links to multiple ${input.subject.label}s`;
      return outcome;
    }

    outcome.status = 'matched';
    outcome.applicationId = match.applicationId;
    if (!starter) throw new Error('Matched starter message is missing');

    if (input.dryRun) {
      outcome.messageCount = (
        await collectCapturableMessages(input.source, thread)
      ).length;
      return outcome;
    }

    const sink = input.sink;
    if (!sink)
      throw new Error('A backfill sink is required unless running a dry run');
    await sink.associate({
      discussableType: input.subject.discussableType,
      guildId: input.guildId,
      parentChannelId: forumChannelId,
      threadId: thread.id,
      starterMessageId: starter.id,
      applicationId: match.applicationId,
    });

    const messages = await collectCapturableMessages(input.source, thread);
    outcome.messageCount = messages.length;
    for (const message of messages) {
      const payload = normalizeMessage(
        snapshotFromMessage(message, {
          guildId: input.guildId,
          parentChannelId: forumChannelId,
        }),
      );
      const result = sink.enqueue({
        eventKey: messageUpsertEventKey({
          messageId: message.id,
          createdAt: message.createdAt,
          editedAt: message.editedAt,
          payload,
        }),
        eventType: 'message.upsert',
        threadId: thread.id,
        messageId: message.id,
        payload,
      });
      if (result === 'accepted') outcome.messagesEnqueued += 1;
      else outcome.messagesAlreadyQueued += 1;
    }

    if (thread.archived === true) {
      sink.enqueue({
        eventKey: threadStatusEventKey(
          thread.id,
          'archived',
          thread.archiveTimestamp ?? 0,
        ),
        eventType: 'thread.update',
        threadId: thread.id,
        messageId: null,
        payload: {
          guild_id: input.guildId,
          parent_channel_id: forumChannelId,
          status: 'archived',
        },
      });
    }
    return outcome;
  } catch (error) {
    outcome.status = 'failed';
    outcome.error = errorMessage(error);
    return outcome;
  }
}

async function collectCapturableMessages(
  source: BackfillSource,
  thread: AnyThreadChannel,
): Promise<Message[]> {
  const collected: Message[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await source.fetchMessagePage(thread, before);
    collected.push(...page.filter(isCapturableDiscordMessage));
    if (page.length < BACKFILL_PAGE_SIZE) return collected;
    before = oldestMessageId(page);
  }
}

function oldestMessageId(messages: readonly Message[]): string {
  return messages.reduce((oldest, message) =>
    BigInt(message.id) < BigInt(oldest.id) ? message : oldest,
  ).id;
}

function sum<T>(items: readonly T[], select: (item: T) => number): number {
  return items.reduce((total, item) => total + select(item), 0);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : 'Unknown error';
}
