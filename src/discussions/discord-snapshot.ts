import { MessageType, type Message } from 'discord.js';
import type { DiscordMessageSnapshot } from './normalize.js';

const DISCUSSION_MESSAGE_TYPES: ReadonlySet<MessageType> = new Set([
  MessageType.Default,
  MessageType.Reply,
]);

export function isCapturableDiscordMessage(message: Message): boolean {
  return !message.author.bot && DISCUSSION_MESSAGE_TYPES.has(message.type);
}

export function snapshotFromMessage(
  message: Message,
  context: { guildId: string; parentChannelId: string },
): DiscordMessageSnapshot {
  return {
    guildId: context.guildId,
    parentChannelId: context.parentChannelId,
    threadId: message.channelId,
    messageId: message.id,
    author: {
      id: message.author.id,
      username: message.author.username,
      globalName: message.author.globalName,
      nickname: message.member?.nickname ?? null,
      avatarUrl: message.author.displayAvatarURL(),
      isBot: message.author.bot,
    },
    content: message.content,
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    attachments: [...message.attachments.values()].map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      url: attachment.url,
      contentType: attachment.contentType,
      size: attachment.size,
    })),
    embeds: message.embeds.map(
      (embed) => embed.toJSON() as Record<string, unknown>,
    ),
  };
}
