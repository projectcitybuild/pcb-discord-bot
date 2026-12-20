import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { WebsiteClient } from '../src/api/website-client.js';

const environment = {
  DISCORD_BOT_TOKEN: 'bot-token',
  DISCORD_GUILD_ID: '12345678901234567',
  WEBHOOK_SECRET: 'webhook-secret',
  WEB_API_BASE_URL: 'https://api.example.test',
  WEB_DISCORD_CONNECT_URL:
    'https://projectcity.build/account/settings/discord/connect',
  WEB_API_CLIENT_ID: 'client-id',
  WEB_API_CLIENT_SECRET: 'client-secret',
  WEB_API_SCOPE: 'discord.roles.sync',
  WEB_API_MAX_RETRIES: '1',
};
const userId = '23456789012345678';
const roleState = {
  discord_user_id: userId,
  guild_id: environment.DISCORD_GUILD_ID,
  linked: true,
  managed_role_ids: ['34567890123456789'],
  desired_role_ids: ['34567890123456789'],
};

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('WebsiteClient', () => {
  it('acquires and caches a Passport client-credentials token', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response({ access_token: 'access-token', expires_in: 3600 }),
      )
      .mockResolvedValueOnce(response(roleState))
      .mockResolvedValueOnce(response(roleState));
    const client = new WebsiteClient(
      loadConfig(environment),
      fetcher,
      async () => undefined,
    );
    await client.getDesiredRoles(userId);
    await client.getDesiredRoles(userId);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[0]?.[0].toString()).toBe(
      'https://api.example.test/oauth/token',
    );
    expect(
      new Headers(fetcher.mock.calls[0]?.[1].headers).get('Content-Type'),
    ).toBe('application/x-www-form-urlencoded');
    expect(fetcher.mock.calls[0]?.[1].body).toContain(
      'grant_type=client_credentials',
    );
    expect(fetcher.mock.calls[1]?.[0].toString()).toBe(
      `https://api.example.test/v3/discord/users/${userId}/roles`,
    );
  });

  it('uses the configured virtual host while connecting to the API base URL', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response({ access_token: 'access-token', expires_in: 3600 }),
      )
      .mockResolvedValueOnce(response(roleState));
    const client = new WebsiteClient(
      loadConfig({
        ...environment,
        WEB_API_BASE_URL: 'http://nginx',
        WEB_API_HOST_HEADER: 'api.localhost',
      }),
      fetcher,
      async () => undefined,
    );

    await client.getDesiredRoles(userId);

    expect(fetcher.mock.calls[0]?.[0].host).toBe('nginx');
    expect(new Headers(fetcher.mock.calls[0]?.[1].headers).get('Host')).toBe(
      'api.localhost',
    );
    const apiHeaders = new Headers(fetcher.mock.calls[1]?.[1].headers);
    expect(apiHeaders.get('Authorization')).toBe('Bearer access-token');
    expect(apiHeaders.get('Host')).toBe('api.localhost');
  });

  it('sends the configured virtual host on the wire', async () => {
    const receivedHosts: string[] = [];
    const server = createServer((request, result) => {
      receivedHosts.push(request.headers.host ?? '');
      result.setHeader('Content-Type', 'application/json');
      result.end(
        JSON.stringify(
          request.url === '/oauth/token'
            ? { access_token: 'access-token', expires_in: 3600 }
            : roleState,
        ),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('HTTP test server did not start');
    const client = new WebsiteClient(
      loadConfig({
        ...environment,
        WEB_API_BASE_URL: `http://127.0.0.1:${address.port}`,
        WEB_API_HOST_HEADER: 'api.localhost',
      }),
    );

    try {
      await expect(client.getDesiredRoles(userId)).resolves.toMatchObject(
        roleState,
      );
      expect(receivedHosts).toEqual(['api.localhost', 'api.localhost']);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('validates API schemas and retries transient failures', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response({ access_token: 'access-token', expires_in: 3600 }),
      )
      .mockResolvedValueOnce(response({ error: 'busy' }, 503))
      .mockResolvedValueOnce(response(roleState));
    const client = new WebsiteClient(
      loadConfig(environment),
      fetcher,
      async () => undefined,
    );
    await expect(client.getDesiredRoles(userId)).resolves.toMatchObject(
      roleState,
    );

    const malformed = new WebsiteClient(
      loadConfig(environment),
      vi
        .fn()
        .mockResolvedValueOnce(
          response({ access_token: 'access-token', expires_in: 3600 }),
        )
        .mockResolvedValueOnce(response({ ...roleState, linked: 'yes' })),
      async () => undefined,
    );
    await expect(malformed.getDesiredRoles(userId)).rejects.toThrow(
      'invalid role-state schema',
    );
  });

  it('reacquires a token after an API authorization rejection', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response({ access_token: 'old-token', expires_in: 3600 }),
      )
      .mockResolvedValueOnce(response({}, 401))
      .mockResolvedValueOnce(
        response({ access_token: 'new-token', expires_in: 3600 }),
      )
      .mockResolvedValueOnce(response(roleState));
    const client = new WebsiteClient(
      loadConfig(environment),
      fetcher,
      async () => undefined,
    );
    await expect(client.getDesiredRoles(userId)).resolves.toMatchObject(
      roleState,
    );
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

describe('WebsiteClient review discussions', () => {
  const threadId = '45678901234567890';
  const messageId = '56789012345678901';
  const reviewScope = 'discord.roles.sync discord.review-discussions.write';
  const messagePayload = {
    guild_id: environment.DISCORD_GUILD_ID,
    parent_channel_id: '67890123456789012',
    author: {
      discord_user_id: userId,
      username: 'builder',
      display_name: null,
      avatar_url: 'https://cdn.example.test/avatar.png',
      is_bot: false,
    },
    content: 'Looks good',
    created_at: '2026-01-01T10:00:00.000Z',
    edited_at: null,
    attachments: [],
    embeds: [],
  };
  const tokenResponse = () =>
    response({ access_token: 'access-token', expires_in: 3600 });

  it('requests the review scope and PUTs the upsert payload with the bearer token', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(response({ id: messageId, deleted: false }));
    const client = new WebsiteClient(
      loadConfig({ ...environment, WEB_API_SCOPE: reviewScope }),
      fetcher,
      async () => undefined,
    );

    await client.upsertReviewDiscussionMessage(
      threadId,
      messageId,
      messagePayload,
    );

    expect(fetcher.mock.calls[0]?.[1].body).toContain(
      'scope=discord.roles.sync+discord.review-discussions.write',
    );
    const [url, init] = fetcher.mock.calls[1] ?? [];
    expect(url.toString()).toBe(
      `https://api.example.test/v3/discord/review-discussions/${threadId}/messages/${messageId}`,
    );
    expect(init.method).toBe('PUT');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer access-token',
    );
    expect(JSON.parse(init.body)).toEqual(messagePayload);
  });

  it('POSTs an association for the given discussable type', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(response({ id: 1, status: 'active' }));
    const client = new WebsiteClient(
      loadConfig({ ...environment, WEB_API_SCOPE: reviewScope }),
      fetcher,
      async () => undefined,
    );

    await client.associateReviewDiscussion({
      discussableType: 'staff_application',
      guildId: environment.DISCORD_GUILD_ID,
      parentChannelId: '67890123456789012',
      threadId,
      starterMessageId: messageId,
      applicationId: 7,
    });

    const [url, init] = fetcher.mock.calls[1] ?? [];
    expect(url.toString()).toBe(
      'https://api.example.test/v3/discord/review-discussions',
    );
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      discussable_type: 'staff_application',
      discussable_id: 7,
      purpose: 'review',
      guild_id: environment.DISCORD_GUILD_ID,
      parent_channel_id: '67890123456789012',
      thread_id: threadId,
      starter_message_id: messageId,
    });
  });

  it('rejects an invalid payload before sending anything', async () => {
    const fetcher = vi.fn();
    const client = new WebsiteClient(
      loadConfig(environment),
      fetcher,
      async () => undefined,
    );

    await expect(
      client.upsertReviewDiscussionMessage(threadId, messageId, {
        ...messagePayload,
        author: {
          ...messagePayload.author,
          avatar_url: 'http://insecure.example.test/a.png',
        },
      }),
    ).rejects.toMatchObject({ retryable: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('treats 404 from a message endpoint as retryable and 422 as permanent', async () => {
    const notLinked = new WebsiteClient(
      loadConfig(environment),
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValue(response({}, 404)),
      async () => undefined,
    );
    await expect(
      notLinked.deleteReviewDiscussionMessage(threadId, messageId),
    ).rejects.toMatchObject({ retryable: true });

    const rejected = new WebsiteClient(
      loadConfig(environment),
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValue(response({}, 422)),
      async () => undefined,
    );
    await expect(
      rejected.upsertReviewDiscussionMessage(
        threadId,
        messageId,
        messagePayload,
      ),
    ).rejects.toMatchObject({ retryable: false });
  });

  it('reacquires the token once after a 401 before succeeding', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(response({}, 401))
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(response({ id: messageId, deleted: false }));
    const client = new WebsiteClient(
      loadConfig(environment),
      fetcher,
      async () => undefined,
    );

    await client.upsertReviewDiscussionMessage(
      threadId,
      messageId,
      messagePayload,
    );

    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('accepts a real 204 delete response over HTTP', async () => {
    const server = createServer((request, result) => {
      if (request.url === '/oauth/token') {
        result.setHeader('Content-Type', 'application/json');
        result.end(
          JSON.stringify({ access_token: 'access-token', expires_in: 3600 }),
        );
        return;
      }
      result.statusCode = 204;
      result.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('HTTP test server did not start');
    const client = new WebsiteClient(
      loadConfig({
        ...environment,
        WEB_API_BASE_URL: `http://127.0.0.1:${address.port}`,
      }),
    );

    try {
      await expect(
        client.deleteReviewDiscussionMessage(threadId, messageId),
      ).resolves.toBeUndefined();
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
