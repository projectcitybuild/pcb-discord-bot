import { describe, expect, it } from 'vitest';
import {
  normalizeMessage,
  messageUpsertEventKey,
  isManagedThread,
} from '../src/discussions/normalize.js';
import type { DiscordMessageSnapshot } from '../src/discussions/normalize.js';
import {
  BUILDER_RANK_APPLICATIONS,
  matchStarterMessage,
  STAFF_APPLICATIONS,
} from '../src/discussions/application-matching.js';
import { guildId, forumId, authorId } from './support/review-fixtures.js';

const snapshot: DiscordMessageSnapshot = {
  guildId,
  parentChannelId: forumId,
  threadId: '42345678901234567',
  messageId: '62345678901234567',
  author: {
    id: authorId,
    username: 'builder',
    globalName: 'Builder Global',
    nickname: null,
    avatarUrl: 'https://cdn.example.test/avatar.png',
    isBot: false,
  },
  content: 'Please review',
  createdAt: new Date('2026-01-01T10:00:00.000Z'),
  editedAt: null,
  attachments: [
    {
      id: '72345678901234567',
      name: null,
      url: 'https://cdn.example.test/file.png',
      contentType: 'image/png',
      size: 1024,
    },
  ],
  embeds: [{ title: 'Application' }],
};

describe('normalizeMessage', () => {
  it('maps Discord fields to the website contract and falls back to the global name', () => {
    const payload = normalizeMessage(snapshot);

    expect(payload).toEqual({
      guild_id: guildId,
      parent_channel_id: forumId,
      author: {
        discord_user_id: authorId,
        username: 'builder',
        display_name: 'Builder Global',
        avatar_url: 'https://cdn.example.test/avatar.png',
        is_bot: false,
      },
      content: 'Please review',
      created_at: '2026-01-01T10:00:00.000Z',
      edited_at: null,
      attachments: [
        {
          id: '72345678901234567',
          filename: 'attachment',
          url: 'https://cdn.example.test/file.png',
          content_type: 'image/png',
          size: 1024,
        },
      ],
      embeds: [{ title: 'Application' }],
    });
  });

  it('prefers the member nickname and keeps created_at when the message was edited', () => {
    const edited = normalizeMessage({
      ...snapshot,
      author: { ...snapshot.author, nickname: 'Nick' },
      content: 'Edited',
      editedAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    expect(edited.author.display_name).toBe('Nick');
    expect(edited.created_at).toBe('2026-01-01T10:00:00.000Z');
    expect(edited.edited_at).toBe('2026-01-01T11:00:00.000Z');
  });
});

describe('messageUpsertEventKey', () => {
  it('changes when the message is edited and is stable for identical deliveries', () => {
    const payload = normalizeMessage(snapshot);
    const original = messageUpsertEventKey({
      messageId: snapshot.messageId,
      createdAt: snapshot.createdAt,
      editedAt: null,
      payload,
    });
    const duplicate = messageUpsertEventKey({
      messageId: snapshot.messageId,
      createdAt: snapshot.createdAt,
      editedAt: null,
      payload: normalizeMessage(snapshot),
    });
    const embedOnlyUpdate = messageUpsertEventKey({
      messageId: snapshot.messageId,
      createdAt: snapshot.createdAt,
      editedAt: null,
      payload: { ...payload, embeds: [{ title: 'Unfurled' }] },
    });

    expect(duplicate).toBe(original);
    expect(embedOnlyUpdate).not.toBe(original);
    expect(original.startsWith(`message:upsert:${snapshot.messageId}:`)).toBe(
      true,
    );
  });
});

describe('isManagedThread', () => {
  const managed = new Set([forumId]);

  it('accepts only threads under a managed forum in the configured guild', () => {
    expect(
      isManagedThread({ parentId: forumId, guildId }, guildId, managed),
    ).toBe(true);
    expect(
      isManagedThread(
        { parentId: '32345678901234567', guildId },
        guildId,
        managed,
      ),
    ).toBe(false);
    expect(
      isManagedThread(
        { parentId: forumId, guildId: '82345678901234567' },
        guildId,
        managed,
      ),
    ).toBe(false);
  });
});

describe('matchStarterMessage', () => {
  it('extracts the application id from a builder rank review link', () => {
    expect(
      matchStarterMessage(
        ['https://projectcity.build/review/builder-ranks/42'],
        BUILDER_RANK_APPLICATIONS,
      ),
    ).toEqual({ kind: 'matched', applicationId: 42 });
    expect(
      matchStarterMessage(
        ['https://projectcity.build/review/builder-ranks/42/?tab=notes#top'],
        BUILDER_RANK_APPLICATIONS,
      ),
    ).toEqual({ kind: 'matched', applicationId: 42 });
  });

  it('reports a missing starter message or missing link as unmatched', () => {
    expect(matchStarterMessage(null, BUILDER_RANK_APPLICATIONS)).toMatchObject({
      kind: 'unmatched',
    });
    expect(
      matchStarterMessage(
        [undefined, 'https://example.test/other/42'],
        BUILDER_RANK_APPLICATIONS,
      ),
    ).toMatchObject({
      kind: 'unmatched',
    });
  });

  it('rejects malformed application ids', () => {
    for (const url of [
      'https://projectcity.build/review/builder-ranks/abc',
      'https://projectcity.build/review/builder-ranks/0',
      'https://projectcity.build/review/builder-ranks/12abc',
    ]) {
      expect(
        matchStarterMessage([url], BUILDER_RANK_APPLICATIONS),
      ).toMatchObject({ kind: 'unmatched' });
    }
  });

  it('is ambiguous when the starter links to several distinct applications', () => {
    expect(
      matchStarterMessage(
        [
          'https://projectcity.build/review/builder-ranks/7',
          'https://projectcity.build/review/builder-ranks/3',
        ],
        BUILDER_RANK_APPLICATIONS,
      ),
    ).toEqual({ kind: 'ambiguous', applicationIds: [3, 7] });
  });

  it('treats repeated links to the same application as a single match', () => {
    expect(
      matchStarterMessage(
        [
          'https://projectcity.build/review/builder-ranks/9',
          'https://projectcity.build/review/builder-ranks/9',
        ],
        BUILDER_RANK_APPLICATIONS,
      ),
    ).toEqual({ kind: 'matched', applicationId: 9 });
  });

  it('matches staff application review links only for the staff subject', () => {
    const staffUrl = 'https://projectcity.build/review/staff-applications/12';
    expect(matchStarterMessage([staffUrl], STAFF_APPLICATIONS)).toEqual({
      kind: 'matched',
      applicationId: 12,
    });
    expect(
      matchStarterMessage([staffUrl], BUILDER_RANK_APPLICATIONS),
    ).toMatchObject({ kind: 'unmatched' });
    expect(
      matchStarterMessage(
        ['https://projectcity.build/review/builder-ranks/12'],
        STAFF_APPLICATIONS,
      ),
    ).toEqual({
      kind: 'unmatched',
      reason: 'no staff application link in starter message',
    });
  });
});
