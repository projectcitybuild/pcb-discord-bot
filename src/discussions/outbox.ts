import Database from 'better-sqlite3';

export type OutboxEventType =
  'message.upsert' | 'message.delete' | 'thread.update';

export type OutboxEventInput = {
  eventKey: string;
  eventType: OutboxEventType;
  threadId: string;
  messageId: string | null;
  payload: unknown;
  now?: number;
};

export type OutboxEvent = {
  eventKey: string;
  eventType: OutboxEventType;
  threadId: string;
  messageId: string | null;
  payload: unknown;
  attempts: number;
};

export type OutboxStats = Record<'pending' | 'delivered' | 'failed', number>;

type OutboxRow = {
  seq: number;
  event_key: string;
  event_type: OutboxEventType;
  thread_id: string;
  message_id: string | null;
  payload: string;
  attempts: number;
};

export class ReviewDiscussionOutbox {
  private readonly database: Database.Database;

  constructor(path: string) {
    this.database = new Database(path);
    this.database.pragma('journal_mode = WAL');
    this.database.pragma('busy_timeout = 5000');
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS review_discussion_outbox (
        event_key TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN ('message.upsert', 'message.delete', 'thread.update')),
        thread_id TEXT NOT NULL,
        message_id TEXT,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS review_discussion_outbox_thread
        ON review_discussion_outbox(thread_id, status);
      CREATE INDEX IF NOT EXISTS review_discussion_outbox_ready
        ON review_discussion_outbox(status, next_attempt_at);
    `);
  }

  enqueue(input: OutboxEventInput): 'accepted' | 'duplicate' {
    const now = input.now ?? Date.now();
    const result = this.database
      .prepare(
        `
      INSERT OR IGNORE INTO review_discussion_outbox
        (event_key, event_type, thread_id, message_id, payload, status, attempts,
         next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
    `,
      )
      .run(
        input.eventKey,
        input.eventType,
        input.threadId,
        input.messageId,
        JSON.stringify(input.payload ?? null),
        now,
        now,
        now,
      );
    return result.changes > 0 ? 'accepted' : 'duplicate';
  }

  /**
   * Returns the oldest pending event for each thread that is due. Later events
   * for a thread stay blocked while an earlier one is pending or retrying.
   */
  claimNext(
    excludedThreads: ReadonlySet<string>,
    now = Date.now(),
  ): OutboxEvent | undefined {
    const rows = this.database
      .prepare(
        `
      SELECT rowid AS seq, event_key, event_type, thread_id, message_id, payload, attempts
      FROM review_discussion_outbox AS candidate
      WHERE status = 'pending'
        AND next_attempt_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM review_discussion_outbox AS earlier
          WHERE earlier.thread_id = candidate.thread_id
            AND earlier.status = 'pending'
            AND earlier.rowid < candidate.rowid
        )
      ORDER BY rowid ASC
    `,
      )
      .all(now) as OutboxRow[];
    const row = rows.find(
      (candidate) => !excludedThreads.has(candidate.thread_id),
    );
    if (!row) return undefined;
    return {
      eventKey: row.event_key,
      eventType: row.event_type,
      threadId: row.thread_id,
      messageId: row.message_id,
      payload: JSON.parse(row.payload) as unknown,
      attempts: row.attempts,
    };
  }

  markDelivered(eventKey: string, now = Date.now()): void {
    this.database
      .prepare(
        `
      UPDATE review_discussion_outbox
      SET status = 'delivered', delivered_at = ?, updated_at = ?, last_error = NULL
      WHERE event_key = ?
    `,
      )
      .run(now, now, eventKey);
  }

  recordFailure(input: {
    eventKey: string;
    retryable: boolean;
    maxAttempts: number;
    retryBaseMs: number;
    retryMaxMs: number;
    error: string;
    now?: number;
  }): 'pending' | 'failed' {
    const now = input.now ?? Date.now();
    const transaction = this.database.transaction((): 'pending' | 'failed' => {
      const row = this.database
        .prepare(
          'SELECT attempts FROM review_discussion_outbox WHERE event_key = ?',
        )
        .get(input.eventKey) as { attempts: number } | undefined;
      const attempts = (row?.attempts ?? 0) + 1;
      const failed = !input.retryable || attempts >= input.maxAttempts;
      const delay = Math.min(
        input.retryBaseMs * 2 ** (attempts - 1),
        input.retryMaxMs,
      );
      this.database
        .prepare(
          `
        UPDATE review_discussion_outbox
        SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
        WHERE event_key = ?
      `,
        )
        .run(
          failed ? 'failed' : 'pending',
          attempts,
          failed ? now : now + delay,
          input.error.slice(0, 300),
          now,
          input.eventKey,
        );
      return failed ? 'failed' : 'pending';
    });
    return transaction();
  }

  stats(): OutboxStats {
    const rows = this.database
      .prepare(
        'SELECT status, COUNT(*) AS count FROM review_discussion_outbox GROUP BY status',
      )
      .all() as Array<{ status: keyof OutboxStats; count: number }>;
    const result: OutboxStats = { pending: 0, delivered: 0, failed: 0 };
    for (const row of rows) result[row.status] = row.count;
    return result;
  }

  get(
    eventKey: string,
  ):
    { status: string; attempts: number; lastError: string | null } | undefined {
    const row = this.database
      .prepare(
        'SELECT status, attempts, last_error FROM review_discussion_outbox WHERE event_key = ?',
      )
      .get(eventKey) as
      | { status: string; attempts: number; last_error: string | null }
      | undefined;
    return (
      row && {
        status: row.status,
        attempts: row.attempts,
        lastError: row.last_error,
      }
    );
  }

  close(): void {
    this.database.close();
  }
}
