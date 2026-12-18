import {
  Events,
  type AnyThreadChannel,
  type Client,
  type Message,
  type PartialMessage,
} from 'discord.js';
import type { Logger } from 'pino';
import type { OutboxEventInput } from './outbox.js';
import {
  isCapturableDiscordMessage,
  snapshotFromMessage,
} from './discord-snapshot.js';
import {
  isManagedThread,
  messageDeleteEventKey,
  messageUpsertEventKey,
  normalizeMessage,
  threadStatusEventKey,
  type ReviewThreadStatus,
} from './normalize.js';
import { sanitizedError } from '../errors.js';

export class ReviewDiscussionCapture {
  constructor(
    private readonly guildId: string,
    private readonly managedChannelIds: ReadonlySet<string>,
    private readonly outbox: { enqueue(input: OutboxEventInput): unknown },
    private readonly logger: Logger,
  ) {}

  attach(client: Client): void {
    client.on(Events.MessageCreate, (message) =>
      this.run('message create', () => this.captureMessage(message)),
    );
    client.on(Events.MessageUpdate, (_previous, message) =>
      this.run('message update', () => this.captureMessage(message)),
    );
    client.on(Events.MessageDelete, (message) =>
      this.run('message delete', () => this.captureDeletion(message)),
    );
    client.on(Events.ThreadUpdate, (previous, thread) =>
      this.run('thread update', () =>
        this.captureArchivalChange(previous, thread),
      ),
    );
    client.on(Events.ThreadDelete, (thread) =>
      this.run('thread delete', () =>
        this.captureThreadStatus(thread, 'deleted'),
      ),
    );
  }

  private run(label: string, task: () => Promise<void>): void {
    task().catch((error: unknown) =>
      this.logger.error(
        { event: label, error: sanitizedError(error) },
        'Review discussion capture failed',
      ),
    );
  }

  private async captureMessage(
    message: Message | PartialMessage,
  ): Promise<void> {
    const complete = message.partial ? await message.fetch() : message;
    const thread = complete.channel;
    if (!thread.isThread()) return;
    const parentId = thread.parentId;
    if (!parentId || !this.isManaged(thread)) return;
    if (!isCapturableDiscordMessage(complete)) return;

    const payload = normalizeMessage(
      snapshotFromMessage(complete, {
        guildId: this.guildId,
        parentChannelId: parentId,
      }),
    );
    this.outbox.enqueue({
      eventKey: messageUpsertEventKey({
        messageId: complete.id,
        createdAt: complete.createdAt,
        editedAt: complete.editedAt,
        payload,
      }),
      eventType: 'message.upsert',
      threadId: thread.id,
      messageId: complete.id,
      payload,
    });
  }

  private async captureDeletion(
    message: Message | PartialMessage,
  ): Promise<void> {
    const channel =
      message.channel ??
      (await message.client.channels.fetch(message.channelId));
    if (!channel?.isThread() || !this.isManaged(channel)) return;
    if (message.author?.bot) return;

    this.outbox.enqueue({
      eventKey: messageDeleteEventKey(message.id),
      eventType: 'message.delete',
      threadId: channel.id,
      messageId: message.id,
      payload: null,
    });
  }

  private async captureArchivalChange(
    previous: AnyThreadChannel,
    thread: AnyThreadChannel,
  ): Promise<void> {
    if (previous.archived === thread.archived) return;
    await this.captureThreadStatus(
      thread,
      thread.archived ? 'archived' : 'active',
      thread.archiveTimestamp,
    );
  }

  private async captureThreadStatus(
    thread: AnyThreadChannel,
    status: ReviewThreadStatus,
    eventTimestampMs?: number | null,
  ): Promise<void> {
    const parentId = thread.parentId;
    if (!parentId || !this.isManaged(thread)) return;
    this.outbox.enqueue({
      eventKey: threadStatusEventKey(
        thread.id,
        status,
        eventTimestampMs ?? Date.now(),
      ),
      eventType: 'thread.update',
      threadId: thread.id,
      messageId: null,
      payload: {
        guild_id: this.guildId,
        parent_channel_id: parentId,
        status,
      },
    });
  }

  private isManaged(thread: AnyThreadChannel): boolean {
    return isManagedThread(thread, this.guildId, this.managedChannelIds);
  }
}
