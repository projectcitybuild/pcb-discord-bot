import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { WebsiteClient } from '../src/api/website-client.js';
import { SyncFailure } from '../src/errors.js';
import { ReviewDiscussionOutbox } from '../src/discussions/outbox.js';
import { ReviewDiscussionWorker } from '../src/discussions/worker.js';
import {
  createDatabasePath,
  reviewConfig,
  threadId,
} from './support/review-fixtures.js';

const messageId = '62345678901234567';
const payload = {
  guild_id: '12345678901234567',
  parent_channel_id: '22345678901234567',
};

function upsert(outbox: ReviewDiscussionOutbox, key: string, now = 0) {
  return outbox.enqueue({
    eventKey: key,
    eventType: 'message.upsert',
    threadId,
    messageId,
    payload: { ...payload, content: key },
    now,
  });
}

function fakeWebsite(
  overrides: Partial<Record<keyof WebsiteClient, unknown>> = {},
) {
  return {
    upsertReviewDiscussionMessage: vi.fn(async () => undefined),
    deleteReviewDiscussionMessage: vi.fn(async () => undefined),
    updateReviewDiscussionThread: vi.fn(async () => undefined),
    ...overrides,
  };
}

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
}

describe('ReviewDiscussionOutbox', () => {
  it('ignores duplicate event keys and keeps pending events across a reopen', () => {
    const path = createDatabasePath();
    const outbox = new ReviewDiscussionOutbox(path);
    expect(upsert(outbox, 'message:upsert:a', 100)).toBe('accepted');
    expect(upsert(outbox, 'message:upsert:a', 101)).toBe('duplicate');
    outbox.close();

    const reopened = new ReviewDiscussionOutbox(path);
    expect(reopened.stats()).toMatchObject({ pending: 1 });
    expect(reopened.claimNext(new Set(), 100)).toMatchObject({
      eventKey: 'message:upsert:a',
      payload: { content: 'message:upsert:a' },
    });
    reopened.close();
  });

  it('blocks later events for a thread until the earlier event is delivered', () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    upsert(outbox, 'first', 100);
    outbox.enqueue({
      eventKey: 'delete',
      eventType: 'message.delete',
      threadId,
      messageId,
      payload: null,
      now: 101,
    });

    expect(outbox.claimNext(new Set(), 200)?.eventKey).toBe('first');
    expect(outbox.claimNext(new Set([threadId]), 200)).toBeUndefined();

    outbox.markDelivered('first', 200);
    expect(outbox.claimNext(new Set(), 200)?.eventKey).toBe('delete');
    outbox.close();
  });

  it('applies bounded exponential backoff and a permanent failure does not block later events', () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    upsert(outbox, 'first', 100);
    const options = {
      retryBaseMs: 10,
      retryMaxMs: 25,
      maxAttempts: 5,
      error: 'boom',
      now: 1000,
    };

    expect(
      outbox.recordFailure({ eventKey: 'first', retryable: true, ...options }),
    ).toBe('pending');
    expect(outbox.claimNext(new Set(), 1009)).toBeUndefined();
    expect(outbox.claimNext(new Set(), 1010)?.eventKey).toBe('first');

    outbox.recordFailure({
      eventKey: 'first',
      retryable: true,
      ...options,
      now: 1010,
    });
    outbox.recordFailure({
      eventKey: 'first',
      retryable: true,
      ...options,
      now: 1030,
    });
    expect(outbox.get('first')).toMatchObject({
      status: 'pending',
      attempts: 3,
      lastError: 'boom',
    });
    expect(outbox.claimNext(new Set(), 1054)).toBeUndefined();
    expect(outbox.claimNext(new Set(), 1055)?.eventKey).toBe('first');

    expect(
      outbox.recordFailure({
        eventKey: 'first',
        retryable: false,
        ...options,
        now: 1100,
      }),
    ).toBe('failed');
    upsert(outbox, 'second', 200);
    expect(outbox.claimNext(new Set(), 1100)?.eventKey).toBe('second');
    outbox.close();
  });
});

describe('ReviewDiscussionWorker', () => {
  function createWorker(
    outbox: ReviewDiscussionOutbox,
    website: ReturnType<typeof fakeWebsite>,
    overrides: Parameters<typeof reviewConfig>[0] = {},
  ) {
    return new ReviewDiscussionWorker(
      outbox,
      website as unknown as WebsiteClient,
      reviewConfig(overrides),
      fakeLogger(),
    );
  }

  it('retries transient failures and never sends a later event for the thread first', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const website = fakeWebsite({
      upsertReviewDiscussionMessage: vi
        .fn()
        .mockRejectedValueOnce(new SyncFailure('not linked yet', true))
        .mockResolvedValue(undefined),
    });
    upsert(outbox, 'create', 0);
    outbox.enqueue({
      eventKey: 'delete',
      eventType: 'message.delete',
      threadId,
      messageId,
      payload: null,
      now: 0,
    });

    const worker = createWorker(outbox, website);
    worker.start();
    await vi.waitFor(() =>
      expect(outbox.get('delete')?.status).toBe('delivered'),
    );
    await worker.stop();

    expect(website.upsertReviewDiscussionMessage).toHaveBeenCalledTimes(2);
    expect(website.deleteReviewDiscussionMessage).toHaveBeenCalledWith(
      threadId,
      messageId,
    );
    expect(
      website.deleteReviewDiscussionMessage.mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      website.upsertReviewDiscussionMessage.mock.invocationCallOrder[1]!,
    );
    outbox.close();
  });

  it('marks an event failed after the maximum transient attempts but keeps it', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const website = fakeWebsite({
      upsertReviewDiscussionMessage: vi
        .fn()
        .mockRejectedValue(
          new SyncFailure('Website API temporarily unavailable', true),
        ),
    });
    upsert(outbox, 'create', 0);

    const worker = createWorker(outbox, website, {
      REVIEW_SYNC_MAX_ATTEMPTS: 3,
    });
    worker.start();
    await vi.waitFor(() => expect(outbox.get('create')?.status).toBe('failed'));
    await worker.stop();

    expect(website.upsertReviewDiscussionMessage).toHaveBeenCalledTimes(3);
    expect(outbox.get('create')).toMatchObject({
      status: 'failed',
      attempts: 3,
      lastError: 'Website API temporarily unavailable',
    });
    outbox.close();
  });

  it('fails permanently on a validation rejection without retrying', async () => {
    const outbox = new ReviewDiscussionOutbox(createDatabasePath());
    const website = fakeWebsite({
      upsertReviewDiscussionMessage: vi
        .fn()
        .mockRejectedValue(
          new SyncFailure(
            'Website API rejected review discussion message upsert (422)',
            false,
          ),
        ),
    });
    upsert(outbox, 'create', 0);

    const worker = createWorker(outbox, website);
    worker.start();
    await vi.waitFor(() => expect(outbox.get('create')?.status).toBe('failed'));
    await worker.stop();

    expect(website.upsertReviewDiscussionMessage).toHaveBeenCalledTimes(1);
    outbox.close();
  });

  it('resumes pending events after a restart when started', async () => {
    const path = createDatabasePath();
    const first = new ReviewDiscussionOutbox(path);
    upsert(first, 'create', 0);
    first.close();

    const reopened = new ReviewDiscussionOutbox(path);
    const website = fakeWebsite();
    const worker = createWorker(reopened, website);
    worker.start();
    await vi.waitFor(() =>
      expect(reopened.get('create')?.status).toBe('delivered'),
    );
    await worker.stop();

    expect(website.upsertReviewDiscussionMessage).toHaveBeenCalledWith(
      threadId,
      messageId,
      expect.objectContaining({ content: 'create' }),
    );
    reopened.close();
  });
});
