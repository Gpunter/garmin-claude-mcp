# garmin-claude-mcp

Connect your Garmin training data to Claude, and let Claude push structured workouts back to your watch. Free to run. No subscription.

Claude reads your sleep, HRV, runs and more straight from Garmin's official Personal API, designs a workout, and writes it to your intervals.icu calendar. Intervals.icu syncs it to Garmin Connect, and it lands on your watch.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kbaudour/garmin-claude-mcp)

## Why it works this way

Garmin's Personal API gives you official access to your own data with a key you create yourself, but it is read-only: it cannot send workouts. Intervals.icu syncs planned workouts to Garmin Connect and has its own documented API. So reading goes straight to Garmin, and workouts go through intervals.icu. Your Garmin password is never needed.

## What you need

- A Garmin device syncing to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account with Garmin connected under Settings > Integrations, and **"Upload planned workouts" turned on**
- Your intervals.icu API key and athlete id, both under Settings > Developer Settings
- A Garmin Personal API key, created at https://connect.garmin.com/app/settings/personalApiToken. **Keys expire**, so note the date: when it passes, create a new one and replace the `GARMIN_API_KEY` secret
- A free Cloudflare account

If "Upload planned workouts" is off, everything below will work perfectly and nothing will ever reach your watch. Check it first.

## Setup

### Option 1: Deploy button

1. Click the button above. Cloudflare forks this repo to your GitHub, provisions the KV namespace and Durable Object, and prompts you for three secrets.
2. Fill in `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, and `MCP_PASSWORD`. Generate the password with `openssl rand -hex 32`. Then add a `GARMIN_API_KEY` secret under Settings > Variables and Secrets.
3. Deploy. You get a URL like `https://garmin-claude-mcp.<subdomain>.workers.dev`.

### Option 2: Manual

```bash
git clone https://github.com/kbaudour/garmin-claude-mcp
cd garmin-claude-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD
npx wrangler secret put GARMIN_API_KEY

npm run deploy
```

### Connect it to Claude

In claude.ai, go to Settings > Connectors > Add custom connector and enter your worker URL **with `/mcp` on the end**:

```
https://garmin-claude-mcp.<subdomain>.workers.dev/mcp
```

That path matters. OAuth discovery lives at the domain root, so login will succeed even with the wrong URL, then the connection fails afterward with "Couldn't connect to the server." If you hit that, delete the connector and re-add it with the `/mcp` path rather than editing the URL in place, so the stale registration is discarded.

You will see a password page. Enter your `MCP_PASSWORD`. Once connected on web, it works on mobile too.

## Tools

| Tools | What they do |
| --- | --- |
| `garmin_get_sleep`, `garmin_get_sleep_history`, `garmin_get_hrv`, `garmin_get_hrv_history` | Sleep stages, scores, naps and overnight HRV |
| `garmin_search_activities`, `garmin_get_activity`, `garmin_get_activity_fit` and 3 more | Runs and other activities, weekly and monthly totals, splits, laps |
| `garmin_get_daily_summary`, `garmin_get_body_battery`, `garmin_get_stress`, `garmin_get_heart_rate` and 4 more | Daily health and recovery |
| `garmin_get_vo2_max`, `garmin_get_heart_rate_zones`, `garmin_get_weight` and 3 more | Fitness and body measurements |
| `garmin_get_nutrition`, `garmin_get_profile_settings` and 2 more | Food log, cycle tracking, profile |
| `listUpcomingEvents`, `createWorkout`, `updateWorkout`, `deleteEvent` | Planned workouts, through intervals.icu |
| `garminStatus`, `garminGet` | Check the Garmin key; reach an endpoint without its own tool |

"Today" uses Europe/London. Set a `TIMEZONE` variable (an IANA name) to change it.

Run the tests with `npm test`.

## First prompt to try

```
Pull my sleep and HRV for the last 7 days and my runs for the
last 14 days.

Based on what you see there, recovery, training load, how recent runs have
gone, design one run for tomorrow. Walk me through your reasoning before you
create it.

Then create it, and list my upcoming events so I can confirm it landed.
```

Then open Garmin Connect and check tomorrow's date.

## Known issues and limits

- **Claude's free plan allows one custom connector.** This uses that slot.
- **The password page has no rate limiting and no CSRF token.** It is a single-user server behind a random 64 character password. Fine for that. Not production auth.
- **`updateWorkout` and `deleteEvent` are lightly tested.** The read tools and `createWorkout` are confirmed working end to end, watch included.
- **Token refresh over long periods is untested.** If the connector goes stale, reconnecting takes a few seconds.
- **Anyone with your worker URL sees the password page.** They cannot get further without the password, but the URL is not secret.

## Cost

$0/month. Cloudflare Workers free tier covers 100,000 requests per day. Intervals.icu's free tier includes Garmin sync. Durable Objects have been on the free tier since April 2025, so older guides saying otherwise are out of date.

## License

MIT

The Garmin tools (`src/garmin/client.ts`, `dates.ts`, `fit.ts`, and `src/mcp/`) are adapted from [barcia/garmin-mcp](https://github.com/barcia/garmin-mcp), commit 4686808, MIT, copyright Iván Barcia. See `src/mcp/LICENSE-barcia-garmin-mcp`.
