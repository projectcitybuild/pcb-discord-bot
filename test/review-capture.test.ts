import {
  Client,
  Events,
  GatewayIntentBits,
  MessageType,
  type AnyThreadChannel,
  type Message,
} from 'discord.js';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { ReviewDiscussionCapture } from '../src/discussions/capture.js';
import {
  ReviewDiscussionOutbox,
  type OutboxEvent,
} from '../src/discussions/outbox.js';
import {
  createDatabasePath,
  fakeMessage,
  fakeThread,
  forumId,
  guildId,
  otherForumId,
  threadId,
} from './support/review-fixtures.js';

const originalCreatedAt = new Date('2026-01-01T10:00:00.000Z');

function setup() {
  const outbox = new ReviewDiscussionOutbox(createDatabasePath());
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger;
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  new ReviewDiscussionCapture(
    guildId,
    new Set([forumId]),
    outbox,
    logger,
  ).attach(client);
  return { client, outbox, logger };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function drainDelivered(outbox: ReviewDiscussionOutbox): OutboxEvent[] {
  const events: OutboxEvent[] = [];
  for (
    let event = outbox.claimNext(new Set(), Date.now());
    event;
    event = outbox.claimNext(new Set(), Date.now())
  ) {
    events.push(event);
    outbox.markDelivered(event.eventKey);
  }
  return events;
}

describe('ReviewDiscussionCapture', () => {
  it('captures a created message and an edit that keeps the original created_at', async () => {
    const { client, outbox } = setup();
    const message = fakeMessage({
      id: '62345678901234567',
      createdAt: originalCreatedAt,
    });
    client.emit(Events.MessageCreate, message);
    await settle();
    const edited = fakeMessage({
      id: '62345678901234567',
      content: 'Edited text',
      createdAt: originalCreatedAt,
      editedAt: new Date('2026-01-01T11:00:00.000Z'),
    });
    client.emit(Events.MessageUpdate, message, edited);
    await settle();

    const [created, updated] = drainDelivered(outbox);
    expect(created).toMatchObject({
      eventType: 'message.upsert',
      threadId,
      messageId: '62345678901234567',
    });
    expect(created?.payload).toMatchObject({
      guild_id: guildId,
      parent_channel_id: forumId,
      content: 'hello',
    });
    expect(updated?.payload).toMatchObject({
      created_at: '2026-01-01T10:00:00.000Z',
      edited_at: '2026-01-01T11:00:00.000Z',
      content: 'Edited text',
    });
    outbox.close();
  });

  it('fetches partial messages before capturing them', async () => {
    const { client, outbox } = setup();
    const full = fakeMessage({ id: '62345678901234567' });
    const partial = {
      ...fakeMessage({ id: '62345678901234567' }),
      partial: true,
      fetch: vi.fn(async () => full),
    };
    client.emit(Events.MessageCreate, partial as unknown as Message);
    await settle();

    expect(partial.fetch).toHaveBeenCalledOnce();
    expect(drainDelivered(outbox)).toHaveLength(1);
    outbox.close();
  });

  it('ignores unrelated forums, other guilds, bot messages, and system messages', async () => {
    const { client, outbox } = setup();
    client.emit(
      Events.MessageCreate,
      fakeMessage({
        id: '62345678901234501',
        thread: fakeThread({ parentId: otherForumId }),
      }),
    );
    client.emit(
      Events.MessageCreate,
      fakeMessage({
        id: '62345678901234502',
        thread: fakeThread({ guildId: '82345678901234567' }),
      }),
    );
    client.emit(
      Events.MessageCreate,
      fakeMessage({ id: '62345678901234503', bot: true }),
    );
    client.emit(
      Events.MessageCreate,
      fakeMessage({ id: '62345678901234504', type: MessageType.ThreadCreated }),
    );
    await settle();

    expect(drainDelivered(outbox)).toEqual([]);
    outbox.close();
  });

  it('enqueues a delete for a managed message and ignores bot-authored deletions', async () => {
    const { client, outbox } = setup();
    client.emit(Events.MessageDelete, fakeMessage({ id: '62345678901234505' }));
    client.emit(
      Events.MessageDelete,
      fakeMessage({ id: '62345678901234506', bot: true }),
    );
    await settle();

    expect(drainDelivered(outbox)).toEqual([
      expect.objectContaining({
        eventType: 'message.delete',
        messageId: '62345678901234505',
      }),
    ]);
    outbox.close();
  });

  it('syncs archive and unarchive transitions only when the archival state changes', async () => {
    const { client, outbox } = setup();
    const active = fakeThread() as unknown as AnyThreadChannel;
    const archived = {
      ...fakeThread(),
      archived: true,
      archiveTimestamp: 1_767_261_600_000,
    } as unknown as AnyThreadChannel;
    client.emit(Events.ThreadUpdate, active, archived);
    client.emit(Events.ThreadUpdate, archived, archived);
    client.emit(Events.ThreadUpdate, archived, active);
    await settle();

    const statuses = drainDelivered(outbox).map(
      (event) => (event.payload as { status: string }).status,
    );
    expect(statuses).toEqual(['archived', 'active']);
    outbox.close();
  });

  it('marks a managed thread deleted and ignores threads outside managed forums', async () => {
    const { client, outbox } = setup();
    client.emit(
      Events.ThreadDelete,
      fakeThread({ parentId: otherForumId }) as unknown as AnyThreadChannel,
    );
    client.emit(
      Events.ThreadDelete,
      fakeThread() as unknown as AnyThreadChannel,
    );
    await settle();

    expect(drainDelivered(outbox)).toEqual([
      expect.objectContaining({
        eventType: 'thread.update',
        threadId,
        payload: {
          guild_id: guildId,
          parent_channel_id: forumId,
          status: 'deleted',
        },
      }),
    ]);
    outbox.close();
  });
});
