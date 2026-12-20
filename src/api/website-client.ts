import { z } from 'zod';
import { Agent, request as undiciRequest } from 'undici';
import type { AppConfig } from '../config.js';
import { SyncFailure } from '../errors.js';

const roleStateSchema = z
  .object({
    discord_user_id: z.string().regex(/^\d{17,20}$/),
    guild_id: z.string().regex(/^\d{17,20}$/),
    linked: z.boolean(),
    managed_role_ids: z.array(z.string().regex(/^\d{17,20}$/)),
    desired_role_ids: z.array(z.string().regex(/^\d{17,20}$/)),
  })
  .strict();

export type RoleState = z.infer<typeof roleStateSchema>;

const snowflakeSchema = z.string().regex(/^\d{17,20}$/);

const httpsUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must be an https URL');

const reviewAttachmentSchema = z
  .object({
    id: snowflakeSchema,
    filename: z.string().min(1).max(255),
    url: httpsUrlSchema,
    content_type: z.string().max(255).nullable(),
    size: z.number().int().min(0).nullable(),
  })
  .strict();

const reviewEmbedsSchema = z
  .array(z.record(z.string(), z.unknown()))
  .max(10)
  .refine(
    (embeds) => phpStyleJsonLength(embeds) <= 65536,
    'embeds payload is too large',
  );

const reviewMessagePayloadSchema = z
  .object({
    guild_id: snowflakeSchema,
    parent_channel_id: snowflakeSchema,
    author: z
      .object({
        discord_user_id: snowflakeSchema,
        username: z.string().max(100),
        display_name: z.string().max(100).nullable(),
        avatar_url: httpsUrlSchema.nullable(),
        is_bot: z.boolean(),
      })
      .strict(),
    content: z.string().max(4000).nullable(),
    created_at: z.iso.datetime(),
    edited_at: z.iso.datetime().nullable(),
    attachments: z.array(reviewAttachmentSchema).max(25),
    embeds: reviewEmbedsSchema,
  })
  .strict();

const reviewThreadPayloadSchema = z
  .object({
    guild_id: snowflakeSchema,
    parent_channel_id: snowflakeSchema,
    status: z.enum(['active', 'archived', 'deleted']),
  })
  .strict();

const reviewAssociationSchema = z
  .object({
    discussableType: z.enum(['builder_rank_application', 'staff_application']),
    guildId: snowflakeSchema,
    parentChannelId: snowflakeSchema,
    threadId: snowflakeSchema,
    starterMessageId: snowflakeSchema,
    applicationId: z.number().int().positive(),
  })
  .strict();

export type ReviewDiscussionMessagePayload = z.input<
  typeof reviewMessagePayloadSchema
>;
export type ReviewDiscussionThreadPayload = z.input<
  typeof reviewThreadPayloadSchema
>;
export type ReviewDiscussionAssociation = z.input<
  typeof reviewAssociationSchema
>;

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
};

type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

type Token = { value: string; expiresAt: number };

export class WebsiteClient {
  private token: Token | undefined;
  private readonly dispatcher: Agent;

  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: Fetch = undiciFetch,
    private readonly wait: (milliseconds: number) => Promise<void> = (
      milliseconds,
    ) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  ) {
    this.dispatcher = new Agent({
      connect: { timeout: config.WEB_API_CONNECT_TIMEOUT_MS },
    });
  }

  async getDesiredRoles(discordUserId: string): Promise<RoleState> {
    const endpoint = new URL(
      `/v3/discord/users/${encodeURIComponent(discordUserId)}/roles`,
      this.baseUrl(),
    );
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.getToken();
      response = await this.requestWithRetries(endpoint, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.status === 401 || response.status === 403) {
        this.token = undefined;
        if (attempt === 0) continue;
        throw new SyncFailure(
          'Website API rejected the machine-client token or scope',
          false,
        );
      }
      break;
    }

    if (!response?.ok) {
      if (response && isTransient(response.status))
        throw new SyncFailure('Website API temporarily unavailable', true);
      throw new SyncFailure(
        `Website API rejected role lookup (${response?.status ?? 'no response'})`,
        false,
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new SyncFailure('Website API returned malformed JSON', false, {
        cause: error,
      });
    }
    const parsed = roleStateSchema.safeParse(payload);
    if (!parsed.success)
      throw new SyncFailure(
        'Website API returned an invalid role-state schema',
        false,
      );
    if (parsed.data.discord_user_id !== discordUserId) {
      throw new SyncFailure(
        'Website API returned role state for a different Discord user',
        false,
      );
    }
    if (
      parsed.data.desired_role_ids.some(
        (id) => !parsed.data.managed_role_ids.includes(id),
      )
    ) {
      throw new SyncFailure(
        'Website API returned a desired role outside the managed role set',
        false,
      );
    }
    return parsed.data;
  }

  async upsertReviewDiscussionMessage(
    threadId: string,
    messageId: string,
    payload: ReviewDiscussionMessagePayload,
  ): Promise<void> {
    const endpoint = this.reviewDiscussionEndpoint(
      `${threadId}/messages/${messageId}`,
      threadId,
      messageId,
    );
    const body = reviewMessagePayloadSchema.safeParse(payload);
    if (!body.success)
      throw new SyncFailure(
        'Review discussion message payload is invalid',
        false,
      );
    const response = await this.sendAuthorized(endpoint, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(body.data),
    });
    expectReviewDiscussionSuccess(response, 'message upsert', true);
  }

  async deleteReviewDiscussionMessage(
    threadId: string,
    messageId: string,
  ): Promise<void> {
    const endpoint = this.reviewDiscussionEndpoint(
      `${threadId}/messages/${messageId}`,
      threadId,
      messageId,
    );
    const response = await this.sendAuthorized(endpoint, { method: 'DELETE' });
    expectReviewDiscussionSuccess(response, 'message delete', true);
  }

  async updateReviewDiscussionThread(
    threadId: string,
    payload: ReviewDiscussionThreadPayload,
  ): Promise<void> {
    const endpoint = this.reviewDiscussionEndpoint(threadId, threadId);
    const body = reviewThreadPayloadSchema.safeParse(payload);
    if (!body.success)
      throw new SyncFailure(
        'Review discussion thread payload is invalid',
        false,
      );
    const response = await this.sendAuthorized(endpoint, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify(body.data),
    });
    expectReviewDiscussionSuccess(response, 'thread update', true);
  }

  async associateReviewDiscussion(
    input: ReviewDiscussionAssociation,
  ): Promise<void> {
    const parsed = reviewAssociationSchema.safeParse(input);
    if (!parsed.success)
      throw new SyncFailure('Review discussion association is invalid', false);
    const endpoint = new URL('/v3/discord/review-discussions', this.baseUrl());
    const response = await this.sendAuthorized(endpoint, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        discussable_type: parsed.data.discussableType,
        discussable_id: parsed.data.applicationId,
        purpose: 'review',
        guild_id: parsed.data.guildId,
        parent_channel_id: parsed.data.parentChannelId,
        thread_id: parsed.data.threadId,
        starter_message_id: parsed.data.starterMessageId,
      }),
    });
    expectReviewDiscussionSuccess(response, 'association', false);
  }

  private reviewDiscussionEndpoint(path: string, ...ids: string[]): URL {
    if (!ids.every((id) => snowflakeSchema.safeParse(id).success))
      throw new SyncFailure('Review discussion identifier is invalid', false);
    return new URL(`/v3/discord/review-discussions/${path}`, this.baseUrl());
  }

  private async sendAuthorized(url: URL, init: RequestInit): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.getToken();
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      const response = await this.requestWithRetries(url, { ...init, headers });
      if (response.status === 401 || response.status === 403) {
        this.token = undefined;
        if (attempt === 0) continue;
        break;
      }
      return response;
    }
    throw new SyncFailure(
      'Website API rejected the machine-client token or scope',
      false,
    );
  }

  private async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 30_000)
      return this.token.value;
    const endpoint = new URL('/oauth/token', this.baseUrl());
    const response = await this.requestWithRetries(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.config.WEB_API_CLIENT_ID,
        client_secret: this.config.WEB_API_CLIENT_SECRET,
        scope: this.config.WEB_API_SCOPE,
      }).toString(),
    });
    if (!response?.ok) {
      if (response && isTransient(response.status))
        throw new SyncFailure(
          'Website OAuth endpoint temporarily unavailable',
          true,
        );
      throw new SyncFailure(
        'Website OAuth client credentials were rejected',
        false,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new SyncFailure(
        'Website OAuth endpoint returned malformed JSON',
        false,
        { cause: error },
      );
    }
    const parsed = z
      .object({
        access_token: z.string().min(1),
        expires_in: z.number().positive(),
      })
      .safeParse(payload);
    if (!parsed.success)
      throw new SyncFailure(
        'Website OAuth endpoint returned an invalid token response',
        false,
      );
    this.token = {
      value: parsed.data.access_token,
      expiresAt: Date.now() + parsed.data.expires_in * 1000,
    };
    return this.token.value;
  }

  private async request(url: URL, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.config.WEB_API_REQUEST_TIMEOUT_MS,
    );
    try {
      const headers = new Headers(init.headers);
      if (this.config.WEB_API_HOST_HEADER)
        headers.set('Host', this.config.WEB_API_HOST_HEADER);
      return await this.fetcher(url, {
        ...init,
        headers,
        signal: controller.signal,
        dispatcher: this.dispatcher,
      } as RequestInit);
    } catch (error) {
      throw new SyncFailure('Website API connection failed', true, {
        cause: error,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async requestWithRetries(
    url: URL,
    init: RequestInit,
  ): Promise<Response> {
    for (
      let attempt = 0;
      attempt <= this.config.WEB_API_MAX_RETRIES;
      attempt += 1
    ) {
      try {
        const response = await this.request(url, init);
        if (!isTransient(response.status)) return response;
        if (attempt === this.config.WEB_API_MAX_RETRIES) {
          throw new SyncFailure(
            'Website API temporarily unavailable after retries',
            true,
          );
        }
      } catch (error) {
        if (
          !(error instanceof SyncFailure) ||
          !error.retryable ||
          attempt === this.config.WEB_API_MAX_RETRIES
        )
          throw error;
      }
      await this.wait(backoff(attempt));
    }
    throw new SyncFailure(
      'Website API temporarily unavailable after retries',
      true,
    );
  }

  async close(): Promise<void> {
    await this.dispatcher.close();
  }

  private baseUrl(): URL {
    const base = new URL(this.config.WEB_API_BASE_URL);
    base.pathname = `${base.pathname.replace(/\/$/, '')}/`;
    return base;
  }
}

function isTransient(status: number): boolean {
  return status === 429 || status >= 500;
}

function expectReviewDiscussionSuccess(
  response: Response,
  operation: string,
  notFoundIsRetryable: boolean,
): void {
  if (response.ok) return;
  if (response.status === 404) {
    throw new SyncFailure(
      `Website API has no review discussion for ${operation} (${response.status})`,
      notFoundIsRetryable,
    );
  }
  if (isTransient(response.status))
    throw new SyncFailure('Website API temporarily unavailable', true);
  throw new SyncFailure(
    `Website API rejected review discussion ${operation} (${response.status})`,
    false,
  );
}

// Mirrors PHP json_encode escaping (escaped slashes and \u-encoded non-ASCII), which the API measures.
function phpStyleJsonLength(value: unknown): number {
  return JSON.stringify(value)
    .replace(/\//g, '\\/')
    .replace(
      /[\u0080-\uffff]/g,
      (character) =>
        `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ).length;
}

function backoff(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 2000);
}

async function undiciFetch(url: URL, init: RequestInit): Promise<Response> {
  const { dispatcher } = init as RequestInit & { dispatcher: Agent };
  const result = await undiciRequest(url, {
    method: init.method ?? 'GET',
    headers: init.headers as HeadersInit,
    ...(typeof init.body === 'string' ? { body: init.body } : {}),
    ...(init.signal ? { signal: init.signal as AbortSignal } : {}),
    dispatcher,
  });
  const headers = new Headers();
  for (const [name, value] of Object.entries(result.headers)) {
    if (value !== undefined)
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Response(
    result.statusCode === 204 ||
      result.statusCode === 205 ||
      result.statusCode === 304
      ? null
      : await result.body.text(),
    {
      status: result.statusCode,
      headers,
    },
  );
}
