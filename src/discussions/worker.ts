import type { Logger } from 'pino';
import type {
  ReviewDiscussionMessagePayload,
  ReviewDiscussionThreadPayload,
  WebsiteClient,
} from '../api/website-client.js';
import type { AppConfig } from '../config.js';
import { sanitizedError, SyncFailure } from '../errors.js';
import type { OutboxEvent, ReviewDiscussionOutbox } from './outbox.js';

export type ReviewDiscussionWorkerConfig = Pick<
  AppConfig,
  | 'QUEUE_CONCURRENCY'
  | 'QUEUE_POLL_INTERVAL_MS'
  | 'QUEUE_RETRY_BASE_MS'
  | 'QUEUE_RETRY_MAX_MS'
  | 'REVIEW_SYNC_MAX_ATTEMPTS'
>;

export type DrainResult = { delivered: number; failed: number };

type Delivery = Pick<
  WebsiteClient,
  | 'upsertReviewDiscussionMessage'
  | 'deleteReviewDiscussionMessage'
  | 'updateReviewDiscussionThread'
>;

type Outcome = 'delivered' | 'pending' | 'failed';

export class ReviewDiscussionWorker {
  private stopping = false;
  private loopPromise: Promise<void> | undefined;
  private wakePoll: (() => void) | undefined;
  private readonly activeThreads = new Set<string>();
  private readonly activeTasks = new Set<Promise<void>>();

  constructor(
    private readonly outbox: ReviewDiscussionOutbox,
    private readonly website: Delivery,
    private readonly config: ReviewDiscussionWorkerConfig,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.loopPromise) return;
    this.stopping = false;
    this.loopPromise = this.run();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.wakePoll?.();
    await this.loopPromise;
    await Promise.all(this.activeTasks);
  }

  /** Delivers every pending event sequentially, waiting out retry delays. For the backfill CLI. */
  async drain(): Promise<DrainResult> {
    const totals: DrainResult = { delivered: 0, failed: 0 };
    for (;;) {
      const event = this.outbox.claimNext(new Set(), Date.now());
      if (event) {
        const outcome = await this.deliver(event);
        if (outcome === 'delivered') totals.delivered += 1;
        if (outcome === 'failed') totals.failed += 1;
        continue;
      }
      if (this.outbox.stats().pending === 0) return totals;
      await new Promise((resolve) =>
        setTimeout(resolve, this.config.QUEUE_POLL_INTERVAL_MS),
      );
    }
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      let claimed = false;
      while (
        !this.stopping &&
        this.activeTasks.size < this.config.QUEUE_CONCURRENCY
      ) {
        let event: OutboxEvent | undefined;
        try {
          event = this.outbox.claimNext(this.activeThreads, Date.now());
        } catch (error) {
          this.logger.error(
            { error: sanitizedError(error) },
            'Review discussion outbox claim failed',
          );
          break;
        }
        if (!event) break;
        claimed = true;
        this.activeThreads.add(event.threadId);
        const threadId = event.threadId;
        const task: Promise<void> = this.deliver(event)
          .then(() => undefined)
          .catch((error: unknown) => {
            this.logger.error(
              { threadId, error: sanitizedError(error) },
              'Review discussion worker failed unexpectedly',
            );
          })
          .finally(() => {
            this.activeThreads.delete(threadId);
            this.activeTasks.delete(task);
          });
        this.activeTasks.add(task);
      }
      if (!claimed) await this.waitForPoll();
    }
  }

  private waitForPoll(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakePoll = undefined;
        resolve();
      }, this.config.QUEUE_POLL_INTERVAL_MS);
      this.wakePoll = () => {
        clearTimeout(timer);
        this.wakePoll = undefined;
        resolve();
      };
    });
  }

  private async deliver(event: OutboxEvent): Promise<Outcome> {
    try {
      await this.send(event);
    } catch (error) {
      const retryable = error instanceof SyncFailure ? error.retryable : true;
      const lastError = sanitizedError(error);
      const status = this.outbox.recordFailure({
        eventKey: event.eventKey,
        retryable,
        maxAttempts: this.config.REVIEW_SYNC_MAX_ATTEMPTS,
        retryBaseMs: this.config.QUEUE_RETRY_BASE_MS,
        retryMaxMs: this.config.QUEUE_RETRY_MAX_MS,
        error: lastError,
      });
      const details = {
        eventType: event.eventType,
        threadId: event.threadId,
        messageId: event.messageId,
        attempts: event.attempts + 1,
        error: lastError,
      };
      if (status === 'failed') {
        this.logger.error(
          details,
          'Review discussion event permanently failed',
        );
        return 'failed';
      }
      this.logger.warn(details, 'Review discussion event will retry');
      return 'pending';
    }
    this.outbox.markDelivered(event.eventKey);
    this.logger.info(
      {
        eventType: event.eventType,
        threadId: event.threadId,
        messageId: event.messageId,
      },
      'Review discussion event delivered',
    );
    return 'delivered';
  }

  private async send(event: OutboxEvent): Promise<void> {
    switch (event.eventType) {
      case 'message.upsert':
        if (!event.messageId)
          throw new SyncFailure(
            'Review discussion message id is missing',
            false,
          );
        return this.website.upsertReviewDiscussionMessage(
          event.threadId,
          event.messageId,
          event.payload as ReviewDiscussionMessagePayload,
        );
      case 'message.delete':
        if (!event.messageId)
          throw new SyncFailure(
            'Review discussion message id is missing',
            false,
          );
        return this.website.deleteReviewDiscussionMessage(
          event.threadId,
          event.messageId,
        );
      case 'thread.update':
        return this.website.updateReviewDiscussionThread(
          event.threadId,
          event.payload as ReviewDiscussionThreadPayload,
        );
    }
  }
}
