# Deployment

How to run the relay in production. The relay is one Node.js process. It serves the WebSocket (`/agent`), a small HTTP
API, the browser SDK (`/sdk/*`) and the built web app, all on one port (8787 by default).

You need Node 22.13 or newer (the relay uses `node:sqlite`), or Docker.

## One click on Render

The **Deploy to Render** button in the README makes a web service from [`render.yaml`](../render.yaml): the relay's
Docker image, running a starter template, with a 1 GB disk for accounts and settings. Render asks for
`OPENAI_API_KEY` when you deploy and generates `RELAY_AUTH_TOKEN` and `TOOL_WEBHOOK_SECRET` itself. The instance is a
paid one (Render's smallest; see Render's pricing), because a free instance has no disk
and would forget every account whenever it sleeps.

After the first deploy:

1. Open `https://<your-service>.onrender.com/app?token=<RELAY_AUTH_TOKEN>`, with the token from the service's
   Environment, and register. The first account is the administrator; the token is what lets it register. Add the rest
   of your team with invitation links from Admin → Accounts.
2. Talk to the agent there, and change it under Admin → Assistant settings. What you save there wins over the template.
3. Set `AUTH_REGISTRATION=off` under the service's Environment once your team has registered, so strangers cannot sign
   up and spend your voice minutes.
4. To change the template, set `MAX_TEMPLATE` to `receptionist`, `store-support` or `smart-home`. For Gemini or Grok,
   set `VOICE_PROVIDER` to `gemini` or `grok` and add `GEMINI_API_KEY` or `XAI_API_KEY`.
5. Open `/ready`. If it lists `proxy-headers-untrusted`, or your users are rate limited together, the number of
   proxies in front of the service differs from the `RELAY_TRUSTED_PROXY_HOPS=1` in `render.yaml`; see
   [reverse proxy](#reverse-proxy-with-tls).

To put the agent on your own site, add the widget with one script tag pointing at the service, and mint session tokens
from your backend with the `RELAY_AUTH_TOKEN` Render generated ([add the agent to your app](../README.md#add-the-agent-to-your-app)).
The template's tools still use sample data: change `templates/<name>/agent-tools.ts` in your fork to call your own
systems, and Render deploys each push.

## Railway

Railway builds the same Dockerfile. In a new project, choose **Deploy from GitHub repo** and pick your fork, then:

- under **Variables**, add `MAX_TEMPLATE` (such as `store-support`), `VOICE_PROVIDER` and its key, and
  `RELAY_AUTH_TOKEN` and `TOOL_WEBHOOK_SECRET` as long random values (`openssl rand -hex 32`);
- attach a **volume** mounted at `/data`, for accounts and settings;
- under **Settings**, set the health check path to `/health`, and generate a public domain for port 8787;
- then follow steps 1 to 5 above, with your Railway domain.

A **Deploy on Railway** button needs a template made in your Railway workspace (Workspace settings → Templates → New
Template, with the variables and volume above, the secrets as `${{secret(64, "abcdef0123456789")}}`). The button then
links to `https://railway.com/new/template/<code>`.

## Build

```bash
npm ci
npm run build
```

`npm run build` runs three steps: `tsc` (type check), `vite build` (the web app into `dist/`) and `npm run build:sdk`
(the browser SDK into `dist/sdk/`). It needs the dev dependencies, so build where you can run `npm ci` in full.

If you only need the SDK, `npm run build:sdk` is enough. The relay checks for `dist/sdk` on each request, so you can
build the SDK without restarting it.

## Run

The server is TypeScript run through `tsx`, which is a normal dependency. There is no compile step for the server.

```bash
NODE_ENV=production node --import tsx server/index.ts
```

The existing test deployment (`deploy-lightsail.command`) copies the built tree to an AWS Lightsail host, runs
`npm ci --omit=dev`, and restarts a pm2 process named `max` that runs `tsx server/index.ts` on port 8787. Both ways
run the same file. Set `NODE_ENV=production` so the relay sends HSTS and reports configuration problems at `/ready`.

The relay reads `.env` from the working directory (through `dotenv`) and from the environment. Set `PORT` to change the
port. It shuts down cleanly on `SIGTERM` and `SIGINT`: it closes sessions with code 1001 and flushes its files.

## Docker

The repository has a multi-stage `Dockerfile`: one stage builds, one installs production dependencies, and the final
image runs as the unprivileged `node` user.

```bash
docker build -t voice-agent-kit .
docker run -d --name relay -p 8787:8787 --env-file .env -v relay-data:/data voice-agent-kit
curl http://localhost:8787/health
```

With Compose:

```bash
cp .env.example .env     # edit it
docker compose up -d --build
docker compose logs -f relay
```

Notes:

- `docker run --env-file` does not strip quotes the way `.env` loaders do. Write values without quotes.
- The image sets `HOME=/data` and `STUDIO_DIR=/data/.max-relay`. Mount a volume at `/data` or you lose
  accounts, history and Studio settings when the container is replaced.
- `/health` reports `local` as its commit unless the build is given it: build with
  `--build-arg GIT_COMMIT=$(git rev-parse --short=12 HEAD)` and the web client is stamped with the same commit.
- To use your own assistant identity, mount the file and point at it:

  ```bash
  docker run -d -p 8787:8787 --env-file .env -v relay-data:/data \
    -v "$PWD/assistant.config.json:/app/assistant.config.json:ro" voice-agent-kit
  ```

  A `toolsModule` or `logo` path in that file is resolved relative to the config file, so mount those files beside it
  inside the container too.

- With [direct SIP](#direct-sip), publish the SIP and RTP ports too, or use host networking: see below.
- With `WEBRTC=on`, also publish the UDP range and set `WEBRTC_PUBLIC_IP`: see
  [WebRTC transport](webrtc.md#what-the-network-needs). The audio goes to those ports directly, not through your
  reverse proxy.
- The image has a `HEALTHCHECK` on `/health`.
- To reach model servers on your host from the container (Ollama, for example), use `host.docker.internal` or a
  Compose network, not `localhost`.
- For a local-model stack, see [local-models.md](local-models.md) and `docker-compose.local-voice.yml`.

## Reverse proxy with TLS

Browsers need a secure origin for the microphone, and a token in a URL needs TLS. Put a proxy in front that terminates
TLS and forwards WebSocket upgrades.

The relay takes WebSocket upgrades on `/agent` and `/companion`, and, once phone calls are set up, on
`/telephony/twilio/stream` and `/telephony/telnyx/stream`. The examples below forward every path; if you list paths
instead, include these, or calls connect and carry no audio.

> **Behind a proxy you must set `RELAY_TRUST_PROXY=on`.** It is off by default, and with it off every client has the
> proxy's address. The per-IP limits on `/agent` connections, logins and sign-ups, and the public embed then become one
> limit shared by everyone: a single visitor, or one script, can lock every user out for a minute at a time.

```dotenv
RELAY_TRUST_PROXY=on
RELAY_TRUSTED_PROXY_HOPS=1
```

With this on, the rate limits read the real client address from `X-Forwarded-For`, counting `RELAY_TRUSTED_PROXY_HOPS`
entries from the right: 1 for Caddy alone, 2 for a CDN in front of Caddy. Turn it on only when the relay is reachable
through the proxy alone: firewall port 8787 so only the proxy reaches it (with Docker, publish it as
`-p 127.0.0.1:8787:8787`). With the setting on and the relay reachable directly, a client can send its own
`X-Forwarded-For` and pick its address. That is why it is not on by default.

The relay helps you notice. At startup it warns when a live backend or Max Cloud runs with the setting off. The first
time a request arrives carrying `X-Forwarded-For` or `Forwarded` while it is off, it logs a warning starting with
`!!!`, and `/ready` lists `proxy-headers-untrusted` under `warnings` from then on (without turning `503`, so a load
balancer does not take the relay out of service over it).

### Caddy

Caddy gets a certificate and handles WebSocket upgrades on its own.

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

### nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    http2 on;
    server_name relay.example.com;

    ssl_certificate     /etc/letsencrypt/live/relay.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # Keep idle sockets open at least as long as the relay's own timeouts.
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_buffering off;
    }
}
```

Query strings carry tokens, so do not write them to access logs. Prefer logging `$uri` rather than `$request_uri` or
`$request`, and keep session tokens short-lived.

## Direct SIP

[Direct SIP](telephony.md#direct-sip-beta) takes calls from a trunk or phone system on the relay's own ports. They do
not go through the reverse proxy: the trunk reaches the relay directly. So it runs on a VM or a server of your own,
not on Render or Railway, which carry HTTP only.

**Ports.** Open these to the trunk's addresses (or to everyone, since the relay ignores the rest) in the host's
firewall and in the cloud provider's (a Lightsail instance's networking tab, an EC2 security group):

| Port                                | For                                               |
| ----------------------------------- | ------------------------------------------------- |
| TCP 5061                            | SIP over TLS (`tls:0.0.0.0:5061`), the one to use |
| UDP 5060, TCP 5060                  | Plain SIP, only on a private network or a VPN     |
| UDP `SIP_RTP_PORTS` (`10000-10199`) | Call audio, two ports a call                      |

**Docker.** Publishing a range of UDP ports one by one is slow, and the audio must come from the addresses in the SDP.
On Linux, run the container with host networking:

```bash
docker run -d --name relay --network host --env-file .env -v relay-data:/data voice-agent-kit
```

Or publish the ports, and set `SIP_PUBLIC_ADDRESS` to the host's public address:

```bash
docker run -d --name relay -p 8787:8787 -p 5061:5061/tcp -p 10000-10199:10000-10199/udp \
  --env-file .env -v relay-data:/data voice-agent-kit
```

**A certificate.** Over TLS the relay needs a certificate for the name the trunk uses to reach it. A Let's Encrypt
certificate for that name works, the same kind as the web relay's. The relay reads the files at startup, and the
user it runs as must be able to read them; certbot's own copies are readable by root only. A renewal hook can copy
them and restart the relay:

```bash
# /etc/letsencrypt/renewal-hooks/deploy/max-sip.sh (executable)
set -e
install -m 0640 -g max "$RENEWED_LINEAGE/fullchain.pem" /etc/max/sip-cert.pem
install -m 0640 -g max "$RENEWED_LINEAGE/privkey.pem" /etc/max/sip-key.pem
systemctl restart max   # or however the relay runs: pm2 restart max, docker restart relay
```

Here `max` is the group of the user the relay runs as. Then set `SIP_TLS_CERT=/etc/max/sip-cert.pem` and
`SIP_TLS_KEY=/etc/max/sip-key.pem`. A restart ends the calls under way, so renewals are best at a quiet hour: certbot
renews 30 days before expiry, at whatever time its timer runs.

**Behind NAT** (most clouds give the VM a private address), set `SIP_PUBLIC_ADDRESS` to the public one: it goes in
`Contact` and in the SDP, which is where the trunk sends its requests and its audio.

## Environment checklist

Before going live:

| Check                      | Setting                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A real backend and its key | `VOICE_PROVIDER` and its API key (see [backends](backends.md)). `mock` is for development.                                                                          |
| Access control             | `RELAY_AUTH_TOKEN` set to a long random value: `openssl rand -hex 32`.                                                                                              |
| Browser origins            | `RELAY_ALLOWED_ORIGINS` set to your site origins, if browsers connect.                                                                                              |
| Proxy awareness            | `RELAY_TRUST_PROXY=on` behind a proxy, with `RELAY_TRUSTED_PROXY_HOPS` set to the hop count. Required.                                                              |
| Production mode            | `NODE_ENV=production`.                                                                                                                                              |
| Rate limits                | `RELAY_CONN_PER_MINUTE` suits your traffic (default 30 per IP per minute).                                                                                          |
| Account sign-up            | `AUTH_REGISTRATION=off` if you use accounts and the team has registered.                                                                                            |
| Contact address            | `CONTACT_EMAIL` set to where your users ask for an account or help, if they should see one.                                                                         |
| Public demo                | `PUBLIC_DEMO` is off unless you want strangers to talk to the assistant at your cost, within [its limits](configuration.md#public-demo).                            |
| Backend switching          | `VOICE_PROVIDER_SWITCHING=off` if clients must not choose a backend.                                                                                                |
| Webhook secrets            | `TOOL_WEBHOOK_SECRET` (or your name) set, and referenced as `${TOOL_WEBHOOK_SECRET}`.                                                                               |
| Assistant identity         | `ASSISTANT_CONFIG` points at your `assistant.config.json`, or run `npm run setup`.                                                                                  |
| Data directory             | A persistent volume or disk for `STUDIO_DIR` / `HOME`. See below.                                                                                                   |
| Spend limit                | A budget alert or hard limit with your model vendor.                                                                                                                |
| Monitoring                 | `METRICS_TOKEN` set if you scrape `/metrics`; `LOG_FORMAT=json` if a log collector parses the lines.                                                                |
| WebRTC                     | Only if you turn it on: `WEBRTC=on`, `WEBRTC_PUBLIC_IP`, and the UDP range `WEBRTC_UDP_PORTS` open in the firewall. See [WebRTC](webrtc.md#what-the-network-needs). |
| Direct SIP                 | `SIP_ALLOWED_SOURCES` or `SIP_TRUNK` set, and `tls:` with `SIP_SRTP=required` on a public address.                                                                  |

All variables are described in `.env.example`. The values for sessions are in [security](security.md#rate-limits).
Note that `RELAY_MAX_PAYLOAD_BYTES` is clamped to 320 KiB–1 MiB; the default is 384 KiB.

## Health and readiness

| Endpoint       | Use it for | Answer                                                                         |
| -------------- | ---------- | ------------------------------------------------------------------------------ |
| `GET /health`  | Liveness   | `200` with JSON: provider, assistant, voice backends, uptime, build, counters. |
| `GET /ready`   | Readiness  | `200` when ready, `503` with a list of issues.                                 |
| `GET /metrics` | Monitoring | Prometheus text format. Only with `METRICS_TOKEN` set; `404` otherwise.        |

`/health` answers `200` whenever the process is up. Point load balancers and container health checks at it.

`/ready` is for deploy gates and dashboards. Its `issues` can contain:

| Issue                             | Meaning                                                                                                                                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider-credentials-missing`    | A live `VOICE_PROVIDER` is set but its key is missing.                                                                                                                                                                           |
| `access-control-not-configured`   | Production mode with no `RELAY_AUTH_TOKEN` and no accounts: anyone can connect, and nobody can make the first account until a token is set.                                                                                      |
| `open-registration-enabled`       | Production, accounts exist, no relay token, and registration is still on.                                                                                                                                                        |
| `accounts-storage-unavailable`    | The accounts file cannot be written.                                                                                                                                                                                             |
| `user-memory-storage-unavailable` | The per-user memory file cannot be written.                                                                                                                                                                                      |
| `companion-storage-unavailable`   | `companion-bindings.json` could not be read at start, or a pairing change could not be written. A failed write clears at the next one that succeeds; an unreadable file needs fixing and a restart. The reason follows the code. |
| `usage-storage-unavailable`       | The usage file could not be read at start. Kept as `usage.json.corrupt-<time>`.                                                                                                                                                  |
| `campaigns-storage-unavailable`   | `CAMPAIGNS_FILE`, or its journal, could not be read, or written twice in a row.                                                                                                                                                  |
| `shutting-down`                   | The relay received a stop signal and is draining.                                                                                                                                                                                |

Both end with what to do. For the usage file see [usage and billing](usage-and-billing.md#what-is-counted); for
campaigns, [calling a list of numbers](telephony.md#calling-a-list-of-numbers). The codes Max Cloud adds
(`cloud-storage-unavailable`, `cloud-secret-key-mismatch`, `cloud-secret-key-previous-invalid`) are in [Max Cloud](cloud.md#turn-it-on) and
[rotating `CLOUD_SECRET_KEY`](cloud.md#rotating-cloud_secret_key).

`/ready` also returns `warnings`: problems an operator should fix that do not make the relay unready, so they never turn
the answer into `503`.

| Warning                           | Meaning                                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proxy-headers-untrusted`         | A request arrived through a proxy (`X-Forwarded-For` or `Forwarded`) while `RELAY_TRUST_PROXY` is off.                                                   |
| `navigation-demo-routes`          | Production without `AMAP_API_KEY`: every route is the built-in demo route, wherever the rider asked to go. Set the Amap key.                             |
| `navigation-key-rejected`         | Amap refuses `AMAP_API_KEY`, so every route fails. Most often the key has an IP allow-list (IP白名单) without this server's address. The log says which. |
| `navigation-quota-exhausted`      | The Amap key's daily quota is used up, so every route fails until it resets.                                                                             |
| `public-demo-storage-unavailable` | The [public demo](configuration.md#public-demo) is on, but the day's total in `public-demo.json` cannot be read, so nobody is let in.                    |
| `cloud-secrets-unreadable`        | Max Cloud holds a stored model key or webhook secret that no configured `CLOUD_SECRET_KEY` can read. See [cloud.md](cloud.md).                           |

Both endpoints send `Cache-Control: no-store`. A relay with `VOICE_PROVIDER=mock` and `NODE_ENV=production` and no token
reports `access-control-not-configured` and `503`: that is the check working.

### Metrics

Set `METRICS_TOKEN` to a long random value (`openssl rand -hex 32`) and scrape `GET /metrics` with it as a bearer token.
Without the token the endpoint answers `404`; with a wrong one, `401`. A Prometheus job:

```yaml
scrape_configs:
  - job_name: max-relay
    scheme: https
    metrics_path: /metrics
    authorization:
      credentials: <METRICS_TOKEN>
    static_configs:
      - targets: ["relay.example.com"]
```

It exports the relay's counters (`max_relay_sessions_total`, `max_relay_rejected_upgrades_total`,
`max_relay_upstream_failures_total`, audio bytes, Max Speech outcomes and more), how long voice sessions take to come
online (`max_relay_session_ready_ms_total` divided by `max_relay_sessions_ready_total` is the average time from the
client's `session.start` to `session.started`; `/health`'s `metricsWindow` has the same two for the last 15 minutes), gauges for open voice sessions and open
`/agent` and `/companion` sockets, the number of account names under login backoff, `max_relay_process_uptime_seconds`
and `max_relay_build_info`. Counters start from zero when the process starts, which Prometheus' `rate()` handles.
With WebRTC on, it also counts what became of WebRTC offers: see [watching WebRTC](webrtc.md#watching-it).

With Max Cloud on, it also exports the billing counters. Alert on the second one: it means finished sessions could not
be written to the ledger (they are kept and retried, but something is wrong with the database or its disk).

| Counter                                            | Counts                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------- |
| `max_cloud_sessions_booked_total`                  | Finished sessions written to the ledger.                                     |
| `max_cloud_booking_failures_total`                 | Failed attempts to write one; the session is kept and retried.               |
| `max_cloud_bookings_retried_total`                 | Sessions booked by a retry after a failed first attempt.                     |
| `max_cloud_sessions_recovered_total`               | Sessions left by a stopped relay, booked up to their last checkpoint.        |
| `max_cloud_topups_credited_total`                  | Paid top-ups credited to a balance.                                          |
| `max_cloud_topups_refused_total`                   | Verified payments that could not be credited.                                |
| `max_cloud_sessions_killed_key_rotation_total`     | Sessions closed because the project key was rotated or deleted.              |
| `max_cloud_spend_cap_refusals_total`               | Tokens or sessions refused, or closed, by a project's monthly limit.         |
| `max_cloud_sessions_ended_store_unavailable_total` | Sessions closed after 30 s of failed checks: the database could not be used. |
| `max_cloud_secrets_unreadable`                     | Stored secrets no configured key can read (a gauge; 0 is healthy).           |

## Scaling

**The relay is single-instance by design: run one process per data directory.** Two processes sharing a data directory,
or two replicas behind one address, give wrong answers rather than more capacity:

- **State in process memory.** Minted session tokens, live voice sessions, the per-customer session caps of Max Cloud,
  the per-IP rate limits and the per-account login backoff exist only inside the process. A second process has its own
  copies, so a token minted on one is refused by the other, and every cap and limit doubles.
- **Whole-file rewrites.** `accounts.json`, `companion-bindings.json`, `user-memory.json`, the usage file, Assistant
  settings' files and the session history archive are each loaded into memory and rewritten in full on every change (write a
  temporary file, then rename). Two processes writing the same file do not merge: the last writer wins, and the other's
  change (a new account, a logout, a pairing, a booked minute) is silently lost.
- **The exception.** Max Cloud's SQLite database is the only store that is safe for concurrent access. Even so, run one
  relay against it: the caps and limits above live in memory.

A single small process handles many sessions, because audio is relayed, not processed. When you need more:

- **Vertical first.** Give the process more CPU and memory. The `pipeline` and `local` backends do the most work in
  the relay, because they detect speech and resample audio there.
- **One relay per region.** Run an independent relay near each group of users, each with its own token and its own
  data directory. They share nothing: each has its own accounts and its own limits.
- **Several relays behind one address** works only if each has its own data directory and you route by a stable key.
  Mint a session token against the relay that will serve the session, because tokens exist only on the relay that
  issued them: route sticky (by the token, the user or a cookie), or have your backend return both the token and the
  relay URL it came from. A connect that lands on another relay gets 401, so your backend must be able to mint again.
  Accounts and Max Cloud do not work this way; run them on one relay.

The relay restarts quickly and revokes all minted session tokens when it does. Login sessions survive a restart. Active
voice sessions drop with close code 1001, and the SDK reconnects with a fresh token.

## Logs

The relay writes plain-text log lines to standard output and standard error, one event per line, with a timestamp,
a level and a source such as `relay` or `sess:8021ea69`. With `LOG_FORMAT=json` each line is instead one JSON object
with `time`, `level`, `scope`, `message` and the event's own fields at the top level (a field that would clash with
those four is renamed `field_<name>`). Collect them with your platform:

```bash
docker compose logs -f relay          # Docker Compose
pm2 logs max                          # the pm2 deployment
journalctl -u voice-relay -f          # a systemd unit
```

`LOG_LEVEL` is `debug`, `info`, `warn` or `error` (default `info`). Speech-recognition text is never logged. Debug
level adds lengths and wake-word decisions. At start, the relay logs its effective configuration, including
warnings such as tools that were dropped and why.

## Data directory

The relay keeps state in one directory, `~/.max-relay` by default (the name is historical). Set `STUDIO_DIR`
to move the files whose last column names it, and `HOME` (or the per-file variables below) to move the rest. In Docker
both are under `/data`.

| File                      | Contents                                                                                                       | Override                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `accounts.json`           | Users and login sessions (passwords and session tokens hashed).                                                | `ACCOUNTS_FILE` (`off` keeps it in memory)                                            |
| `user-memory.json`        | Per-user conversation memory.                                                                                  | `USER_MEMORY_FILE` (`off` disables it)                                                |
| `testing.sqlite`          | QA evidence, runs, reviews, policies and audit log.                                                            | `TESTING_DATABASE` (`off` for ephemeral runs)                                         |
| `sessions.jsonl`          | Append-only archive of completed sessions, with transcripts.                                                   | `TESTING_HISTORY_DIR` (`off` disables it), or `TESTING_HISTORY_FILE` to name the file |
| `companion-bindings.json` | Phone pairing for the wearable companion app.                                                                  | `COMPANION_BINDINGS_FILE`                                                             |
| `assistant.config.json`   | The assistant saved from Admin → Assistant settings. Wins over `./assistant.config.json`.                      | `STUDIO_DIR`, or `ASSISTANT_CONFIG` to name a file                                    |
| `voice-backends.json`     | Voice backend keys and models entered in Assistant settings (mode 600).                                        | `STUDIO_DIR`                                                                          |
| `brand-logo.svg` / `.png` | A logo uploaded in Assistant settings.                                                                         | `STUDIO_DIR`                                                                          |
| `config-history/`         | The last 50 assistant configs that went live, for restoring one from Assistant settings.                       | `STUDIO_DIR`                                                                          |
| `usage.json`              | The voice-minutes meter, kept whether or not `USAGE_MONTHLY_MINUTES` is set.                                   | `STUDIO_DIR`                                                                          |
| `public-demo.json`        | The public demo's minutes used today, when `PUBLIC_DEMO` is on. Visitors' addresses are not in it.             | `STUDIO_DIR`                                                                          |
| `cloud.sqlite`            | Max Cloud customers and their balances, when Max Cloud is on.                                                  | `STUDIO_DIR`                                                                          |
| `knowledge-embeddings/`   | Cached knowledge-base vectors, when `KNOWLEDGE_EMBEDDINGS_MODEL` is set.                                       | `STUDIO_DIR`, or `KNOWLEDGE_EMBEDDINGS_CACHE` (`off` disables it)                     |
| the `CAMPAIGNS_FILE` path | Call campaigns, and beside it `<path>.journal`. Written only when `CAMPAIGNS_FILE` is set; it can be anywhere. | `CAMPAIGNS_FILE`                                                                      |

Back this directory up if you use accounts, Max Cloud or Assistant settings. It contains transcripts of user conversations, so protect
it like user data, and set a retention policy (`TESTING_HISTORY_MAX_SESSIONS`, `TESTING_ARCHIVE_MAX_SESSIONS`). If you
embed the SDK only and want no persistence, you can set `ACCOUNTS_FILE=off`, `USER_MEMORY_FILE=off` and
`TESTING_DATABASE=off`.

Minted session tokens (`vst_...`) are never written to disk. Login session tokens are stored only as SHA-256 hashes; see
[security](security.md#accounts).

## Updating

1. Build the new version (`npm run build`, or `docker build`).
2. Replace the running process: **stop the old process, then start the new one.** Do not run a rolling or
   blue-green deploy that starts the new process while the old one still runs against the same data directory: for
   that overlap both write the same files, and whichever writes last silently undoes the other (see
   [Scaling](#scaling)). `SIGTERM` makes the old process close sessions with 1001 and flush its files before it exits;
   wait for it to exit. Clients reconnect.
3. Check `/ready` and `/health`. `build.gitCommit` in the answer tells you which version is running. An image built with
   a plain `docker build` has no `.git` and reports `local`; built with
   `--build-arg GIT_COMMIT=$(git rev-parse --short=12 HEAD)` it reports that commit.

In Docker Compose this is the default (`docker compose up -d` stops the old container first). In Kubernetes use the
`Recreate` strategy with one replica. With pm2, `pm2 restart` stops before it starts; do not use `pm2 reload` or cluster
mode.

The first start of this version rewrites `accounts.json` so that it holds session-token hashes instead of the tokens
themselves. Existing logins keep working. An older relay cannot read the hashes back, so after a rollback to an older
version everyone has to sign in again.

`deploy-lightsail.command` automates this for the maintainers' own test server and rolls back when the health check
fails. It is specific to that host, so treat it as an example.

Updating the relay does not update the apps. After a deploy, `npm run publish:updates` publishes new Android, helmet
board and iOS builds, and they update themselves from the relay's `/updates/` routes. See
[App updates over the air](updates.md).
