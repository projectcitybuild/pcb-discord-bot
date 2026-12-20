import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  type AnyThreadChannel,
  type Message,
} from 'discord.js';
import pino from 'pino';
import { WebsiteClient } from '../api/website-client.js';
import { loadConfig } from '../config.js';
import {
  BACKFILL_PAGE_SIZE,
  runReviewDiscussionBackfill,
  type BackfillReport,
  type BackfillSink,
  type BackfillSource,
} from '../discussions/backfill.js';
import type { BackfillSubject } from '../discussions/application-matching.js';
import { ReviewDiscussionOutbox } from '../discussions/outbox.js';
import { ReviewDiscussionWorker } from '../discussions/worker.js';

export type BackfillCommand = {
  /** The npm script that runs this backfill. */
  script: string;
  subject: BackfillSubject;
};

function usage(command: BackfillCommand): string {
  return `Usage: npm run ${command.script} -- [--dry-run] [--report <path>]

Links every thread in REVIEW_DISCUSSION_CHANNEL_IDS to the ${command.subject.label}
named in its starter message, then queues and delivers its messages to the website.
Threads that link to no ${command.subject.label} are reported as unmatched and skipped.

Re-running is the resume mechanism: association and message upserts are idempotent and
outbox event keys are deterministic, so re-running creates no duplicates.
Stop the bot before running this command so that only one process delivers outbox events.

Options:
  --dry-run        Match threads and count messages. Makes no API calls and writes nothing.
  --report <path>  Write the JSON report to this path.
  -h, --help       Show this help.
`;
}

/** Runs a backfill command from the command line, setting the process exit code. */
export function runBackfillCommand(command: BackfillCommand): void {
  main(command).catch((error: unknown) => {
    process.stderr.write(
      `Backfill failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exitCode = 1;
  });
}

async function main(command: BackfillCommand): Promise<void> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      report: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(usage(command));
    return;
  }

  const config = loadConfig();
  if (config.REVIEW_DISCUSSION_CHANNEL_IDS.length === 0)
    throw new Error(
      'REVIEW_DISCUSSION_CHANNEL_IDS must list at least one forum channel',
    );
  const dryRun = values['dry-run'];
  const logger = pino({ level: config.LOG_LEVEL });

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });
  const ready = new Promise<void>((resolve) =>
    client.once(Events.ClientReady, () => resolve()),
  );

  let outbox: ReviewDiscussionOutbox | undefined;
  let website: WebsiteClient | undefined;
  try {
    let sink: BackfillSink | null = null;
    if (!dryRun) {
      await mkdir(dirname(config.SQLITE_PATH), { recursive: true });
      outbox = new ReviewDiscussionOutbox(config.SQLITE_PATH);
      website = new WebsiteClient(config);
      const worker = new ReviewDiscussionWorker(
        outbox,
        website,
        config,
        logger,
      );
      const sinkOutbox = outbox;
      const sinkWebsite = website;
      sink = {
        associate: (input) => sinkWebsite.associateReviewDiscussion(input),
        enqueue: (input) => sinkOutbox.enqueue(input),
        drain: () => worker.drain(),
      };
    }

    await client.login(config.DISCORD_BOT_TOKEN);
    await ready;

    const report = await runReviewDiscussionBackfill({
      subject: command.subject,
      guildId: config.DISCORD_GUILD_ID,
      forumChannelIds: config.REVIEW_DISCUSSION_CHANNEL_IDS,
      dryRun,
      source: discordBackfillSource(client, config.DISCORD_GUILD_ID),
      sink,
      logger,
    });

    if (values.report)
      await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(formatSummary(command, report));
    process.exitCode =
      report.totals.failed + report.totals.eventsFailed > 0 ? 1 : 0;
  } finally {
    client.destroy();
    outbox?.close();
    await website?.close();
  }
}

function discordBackfillSource(
  client: Client,
  guildId: string,
): BackfillSource {
  return {
    async listForumThreads(forumChannelId) {
      const channel = await client.channels.fetch(forumChannelId);
      if (!channel || channel.type !== ChannelType.GuildForum)
        throw new Error(`Channel ${forumChannelId} is not a forum channel`);
      if (channel.guildId !== guildId)
        throw new Error(
          `Channel ${forumChannelId} is not in the configured guild`,
        );
      const threads = new Map<string, AnyThreadChannel>();
      const active = await channel.threads.fetchActive();
      const archived = await channel.threads.fetchArchived({ fetchAll: true });
      for (const thread of [
        ...active.threads.values(),
        ...archived.threads.values(),
      ])
        threads.set(thread.id, thread);
      return [...threads.values()];
    },
    fetchStarterMessage: (thread) => thread.fetchStarterMessage(),
    async fetchMessagePage(thread, before) {
      const messages = await thread.messages.fetch(
        before === undefined
          ? { limit: BACKFILL_PAGE_SIZE }
          : { limit: BACKFILL_PAGE_SIZE, before },
      );
      return [...messages.values()] as Message[];
    },
  };
}

function formatSummary(
  command: BackfillCommand,
  report: BackfillReport,
): string {
  const { totals } = report;
  return [
    `Backfill of ${command.subject.label} discussions${report.dryRun ? ' (dry run, nothing written)' : ''} complete`,
    `  threads: ${totals.threads} (matched ${totals.matched}, unmatched ${totals.unmatched}, ambiguous ${totals.ambiguous}, failed ${totals.failed})`,
    `  messages: ${totals.messagesFound} found, ${totals.messagesEnqueued} enqueued, ${totals.messagesAlreadyQueued} already queued`,
    `  events: ${totals.eventsDelivered} delivered, ${totals.eventsFailed} failed`,
    '',
  ].join('\n');
}
