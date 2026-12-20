import { MessageType, type AnyThreadChannel, type Message } from 'discord.js';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  runReviewDiscussionBackfill,
  type BackfillSink,
  type BackfillSource,
} from '../src/discussions/backfill.js';
import {
  BUILDER_RANK_APPLICATIONS,
  STAFF_APPLICATIONS,
} from '../src/discussions/application-matching.js';
import { ReviewDiscussionOutbox } from '../src/discussions/outbox.js';
import {
  createDatabasePath,
  fakeMessage,
  fakeThread,
  forumId,
  guildId,
  otherForumId,
} from './support/review-fixtures.js';

const applicationUrl = (id: number) =>
  `https://projectcity.build/review/builder-ranks/${id}`;
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Pick<Logger, 'info' | 'warn' | 'error'>;

type FakeEntry = {
  thread: ReturnType<typeof fakeThread>;
  starterUrls: string[] | null;
  messages: Message[];
};

function snowflake(offset: number): string {
  return String(62345678901234567n + BigInt(offset));
}

function fakeSource(entries: FakeEntry[]): BackfillSource {
  const find = (thread: AnyThreadChannel) =>
    entries.find((entry) => entry.thread.id === thread.id)!;
  return {
    listForumThreads: async (channelId) =>
      entries
        .filter((entry) => entry.thread.parentId === channelId)
        .map((entry) => entry.thread as unknown as AnyThreadChannel),
    fetchStarterMessage: async (thread) => {
      const entry = find(thread);
      if (!entry.starterUrls) return null;
      return fakeMessage({
        id: thread.id,
        thread: entry.thread,
        bot: true,
        embeds: entry.starterUrls.map((url) => ({ url })),
      });
    },
    fetchMessagePage: async (thread, before) =>
      find(thread)
        .messages.filter(
          (message) =>
            before === undefined || BigInt(message.id) < BigInt(before),
        )
        .sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? -1 : 1))
        .slice(0, 100),
  };
}

function threadWithMessages(
  id: string,
  count: number,
  overrides: {
    starterUrls?: string[] | null;
    archived?: boolean;
    parentId?: string;
  } = {},
): FakeEntry {
  const thread = fakeThread({
    id,
    parentId: overrides.parentId ?? forumId,
    archived: overrides.archived ?? false,
  });
  return {
    thread,
    starterUrls:
      overrides.starterUrls === undefined
        ? [applicationUrl(42)]
        : overrides.starterUrls,
    messages: Array.from({ length: count }, (_, index) =>
      fakeMessage({
        id: snowflake(index + 1),
        thread,
        content: `message ${index}`,
      }),
    ),
  };
}

function liveSink(
  outbox: ReviewDiscussionOutbox,
  overrides: Partial<BackfillSink> = {},
): BackfillSink {
  return {
    associate: vi.fn(async () => undefined),
    enqueue: (input) => outbox.enqueue(input),
    drain: vi.fn(async () => ({ delivered: 0, failed: 0 })),
    ...overrides,
  };
}

describe('runReviewDiscussionBackfill', () => {
  it('reports matched, unmatched and ambiguous threads without writing anything in a dry run', async () => {
    const entries = [
      threadWithMessages('42345678901234501', 2),
      threadWithMessages('42345678901234502', 1, { starterUrls: null }),
      threadWithMessages('42345678901234503', 1, {
        starterUrls: [applicationUrl(1), applicationUrl(2)],
      }),
      threadWithMessages('42345678901234504', 3, { parentId: otherForumId }),
    ];

    const report = await runReviewDiscussionBackfill({
      subject: BUILDER_RANK_APPLICATIONS,
      guildId,
      forumChannelIds: [forumId],
      dryRun: true,
      source: fakeSource(entries),
      sink: null,
      logger,
    });

    expect(report.dryRun).toBe(true);
    expect(report.totals).toMatchObject({
      threads: 3,
      matched: 1,
      unmatched: 1,
      ambiguous: 1,
      failed: 0,
      messagesFound: 2,
      messagesEnqueued: 0,
      eventsDelivered: 0,
    });
    expect(
      report.threads.find((thread) => thread.status === 'ambiguous')
        ?.applicationIds,
    ).toEqual([1, 2]);
    expect(
      report.threads.find((thread) => thread.status === 'unmatched')?.reason,
    ).toBe('starter message not found');
  });

  it('links each thread before enqueuing its messages and syncs archived threads', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const sink = liveSink(outbox);
    const archived = threadWithMessages('42345678901234505', 2, {
      archived: true,
    });
    archived.messages.push(
      fakeMessage({ id: snowflake(99), thread: archived.thread, bot: true }),
    );

    const report = await runReviewDiscussionBackfill({
      subject: BUILDER_RANK_APPLICATIONS,
      guildId,
      forumChannelIds: [forumId],
      dryRun: false,
      source: fakeSource([archived]),
      sink,
      logger,
    });

    expect(sink.associate).toHaveBeenCalledWith({
      discussableType: 'builder_rank_application',
      guildId,
      parentChannelId: forumId,
      threadId: archived.thread.id,
      starterMessageId: archived.thread.id,
      applicationId: 42,
    });
    expect(report.threads[0]).toMatchObject({
      status: 'matched',
      messageCount: 2,
      messagesEnqueued: 2,
    });
    expect(outbox.stats()).toEqual({ pending: 3, delivered: 0, failed: 0 });
    expect(sink.drain).toHaveBeenCalledOnce();
    outbox.close();
  });

  it('is idempotent: re-running enqueues nothing new', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const entries = [threadWithMessages('42345678901234506', 3)];
    const run = () =>
      runReviewDiscussionBackfill({
        subject: BUILDER_RANK_APPLICATIONS,
        guildId,
        forumChannelIds: [forumId],
        dryRun: false,
        source: fakeSource(entries),
        sink: liveSink(outbox),
        logger,
      });

    const first = await run();
    const second = await run();

    expect(first.totals.messagesEnqueued).toBe(3);
    expect(second.totals).toMatchObject({
      messagesEnqueued: 0,
      messagesAlreadyQueued: 3,
    });
    expect(outbox.stats().pending).toBe(3);
    outbox.close();
  });

  it('records a failed association and enqueues none of its messages', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const sink = liveSink(outbox, {
      associate: vi.fn(async () => {
        throw new Error(
          'Website API rejected review discussion association (409)',
        );
      }),
    });

    const report = await runReviewDiscussionBackfill({
      subject: BUILDER_RANK_APPLICATIONS,
      guildId,
      forumChannelIds: [forumId],
      dryRun: false,
      source: fakeSource([threadWithMessages('42345678901234507', 2)]),
      sink,
      logger,
    });

    expect(report.threads[0]).toMatchObject({
      status: 'failed',
      error: 'Website API rejected review discussion association (409)',
    });
    expect(report.totals.failed).toBe(1);
    expect(outbox.stats().pending).toBe(0);
    outbox.close();
  });

  it('pages through every message in a thread', async () => {
    const report = await runReviewDiscussionBackfill({
      subject: BUILDER_RANK_APPLICATIONS,
      guildId,
      forumChannelIds: [forumId],
      dryRun: true,
      source: fakeSource([threadWithMessages('42345678901234508', 101)]),
      sink: null,
      logger,
    });

    expect(report.threads[0]?.messageCount).toBe(101);
  });

  it('excludes system messages from the count', async () => {
    const entry = threadWithMessages('42345678901234509', 1);
    entry.messages.push(
      fakeMessage({
        id: snowflake(50),
        thread: entry.thread,
        type: MessageType.ThreadCreated,
      }),
    );

    const report = await runReviewDiscussionBackfill({
      subject: BUILDER_RANK_APPLICATIONS,
      guildId,
      forumChannelIds: [forumId],
      dryRun: true,
      source: fakeSource([entry]),
      sink: null,
      logger,
    });

    expect(report.threads[0]?.messageCount).toBe(1);
  });

  it('links staff application threads as staff applications', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const sink = liveSink(outbox);
    const staffThread = threadWithMessages('42345678901234510', 2, {
      starterUrls: ['https://projectcity.build/review/staff-applications/7'],
    });
    const builderThread = threadWithMessages('42345678901234511', 1);

    const report = await runReviewDiscussionBackfill({
      subject: STAFF_APPLICATIONS,
      guildId,
      forumChannelIds: [forumId],
      dryRun: false,
      source: fakeSource([staffThread, builderThread]),
      sink,
      logger,
    });

    expect(sink.associate).toHaveBeenCalledOnce();
    expect(sink.associate).toHaveBeenCalledWith({
      discussableType: 'staff_application',
      guildId,
      parentChannelId: forumId,
      threadId: staffThread.thread.id,
      starterMessageId: staffThread.thread.id,
      applicationId: 7,
    });
    expect(report.totals).toMatchObject({
      matched: 1,
      unmatched: 1,
      messagesEnqueued: 2,
    });
    outbox.close();
  });
});
