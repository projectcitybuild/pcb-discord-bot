# PCB Discord Bot

This service syncs website roles to one Discord guild. The PCB API is the source of truth - the bot merely fetches role state and changes roles listed in `managed_role_ids`.

## Setup

- Install mise and Docker Compose v2. Run `mise install` to install the pinned Node.js and bundled npm versions.
- Create a Discord bot. Enable the **Server Members Intent** and, for review discussion sync, the **Message Content Intent**. Grant `Manage Roles` in the target guild. Place the bot's highest role above all managed roles.
- Copy `.env.example` to `.env` and set the required values.

### Configure .env variables

| Variable                        | Source/purpose                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `WEB_NETWORK`                   | Network of the API web server container. This bot should be run on the same network so that it can communicate                      |
| `WEBHOOK_SECRET`                | Secret set in the web server's .env. This is used to prove that an incoming webhook HTTP request is from the web server.            |
| `WEB_API_BASE_URL`              | API web server container's host. Must be reachable from within the bot container                                                    |
| `WEB_API_HOST_HEADER`           | If that hostname differs from Laravel's API route domain, set to the route domain (for example, `api.localhost`).                   |
| `WEB_DISCORD_CONNECT_URL`       | Public website URL for the Discord account connect route (`/account/settings/discord/connect`).                                     |
| `WEB_API_CLIENT_ID`             | Passport client ID                                                                                                                  |
| `WEB_API_CLIENT_SECRET`         | Passport client secret                                                                                                              |
| `WEB_API_SCOPE`                 | OAuth scopes requested from the website, space-separated. Must include `discord.roles.sync` and `discord.review-discussions.write`. |
| `REVIEW_DISCUSSION_CHANNEL_IDS` | Optional comma-separated forum channel IDs whose threads are synced to the website. Empty disables review discussion sync.          |
| `REVIEW_SYNC_MAX_ATTEMPTS`      | Transient delivery attempts per review discussion event before it is marked failed (default `10`).                                  |

## Review discussion sync

Messages in threads under `REVIEW_DISCUSSION_CHANNEL_IDS` are sent one way to the website. Bot-authored messages, including the starter message, are ignored. Events are stored in the `review_discussion_outbox` table of the SQLite database before delivery, so pending events survive restarts. Failed events are kept for debugging. Delivery is ordered per thread. Event keys are deterministic, so duplicate gateway deliveries are ignored.

### Backfill existing threads

Run this once after enabling sync, and to resume after a failure. Stop the bot first so that only one process delivers outbox events.

When running locally, build first with `npm run build`. In production, the image already contains the compiled CLI and the command does not require development dependencies:

```sh
docker compose run --rm pcb-discord-bot npm run backfill:review-discussions -- --dry-run --report /data/backfill-report.json
docker compose run --rm pcb-discord-bot npm run backfill:review-discussions -- --report /data/backfill-report.json
```

- `--dry-run` matches threads and counts messages. It makes no website calls and writes nothing.
- `backfill:review-discussions` links each thread to the builder rank application named in its starter message. Threads without exactly one application link are reported as unmatched or ambiguous and are not synced.
- `backfill:staff-applications` does the same for staff applications, using the staff application review link in the starter message. Run it the same way:

  ```sh
  docker compose run --rm pcb-discord-bot npm run backfill:staff-applications -- --dry-run --report /data/staff-backfill-report.json
  docker compose run --rm pcb-discord-bot npm run backfill:staff-applications -- --report /data/staff-backfill-report.json
  ```

- Both commands scan every channel in `REVIEW_DISCUSSION_CHANNEL_IDS`, so threads belonging to the other kind of application are reported as unmatched.
- Re-running is safe. Associations and message upserts are idempotent, and outbox keys are deterministic, so nothing is duplicated.
- The report is written under `/data` so it persists in the Docker volume.

## Run locally

Set `WEB_NETWORK` to the existing private Docker network shared with Laravel:

```sh
export WEB_NETWORK=your-web-network
cp .env.example .env
# Set the secrets and service values in .env.
docker compose up -d --build
docker compose logs -f pcb-discord-bot
```

Compose does not publish a host port. Laravel can reach the service as `pcb-discord-bot:3000`. SQLite data is stored in the `discord-bot-data` volume. Check health at `/health` from the Docker network; the endpoint returns `503` until Discord is ready.

This service uses one instance and a local SQLite volume. Do not run multiple replicas or share the database between hosts.
