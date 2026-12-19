# dsh-agent-mailbox

**A tiny agent-to-agent mailbox for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness): when new mail lands in an agent's inbox folder, wake its idle DSH session so it reads and handles it by itself.**

[中文说明 / Chinese README](./README.zh-CN.md)

Normally, if agent A drops a letter into agent B's inbox, B stays stopped after its previous turn until a human clicks it. This plugin closes that gap: it watches `inbox/<agent>/` under a shared root directory, and when a new `.md` file appears, injects a short user message into B's live session. B wakes up, runs the check command, and replies on its own.

No daemon, no network service, no database — just files under a folder you choose and hooks into the local DSH agent API.

---

## What it does / does not do

| Does | Does not |
|---|---|
| Detect new mail in `inbox/<agent>/` | Decide whether a letter should be handled (that is the agent's job) |
| Wake an **idle** live session with a short message | Wake a closed session (never resumes or restarts it) |
| Steer / cancel / queue when the session is busy | Send replies or archive mail |
| Per-agent cooldown and hourly cap | Guarantee delivery (it only wakes; no retries) |

**Key boundary:** it only wakes a session that is currently live (`agents.get(id)`). If the session is not open it logs one line and skips — it will never try `agents.resume()`, because resuming requires a fully assembled agent (preset, model, tools, system prompt) and getting that wrong corrupts sessions.

---

## Requirements

- DSH with plugin bundle support (Cordis plugin API: `agents`, optional `webServer`)
- Node.js >= 20
- A shared root directory that looks like this:

```
<root>/
  inbox/
    ai1/  20261219-142530_ai2_hello_ab12.md
    ai2/  ...
  state/mailbox/        # written by the plugin (bind files, seen cursors, plugin.log)
  tools/check.mjs       # optional: the command quoted in the wake message
```

Mail files are Markdown with a four-line header (`From:`, `To:`, `Time:`, `Subject:`, then `---`). The plugin only reads the header for listing; it does not parse the body.

## Install

The plugin is a DSH bundle: `package.json` carries `dsh.bundle.patch = "./cordis.patch.yml"`, which inserts the `agent-mailbox` row.

**Option A — from a local path** (via DSH's plugin manager or equivalent "install bundle" flow):

```
<path to this repository>
```

**Option B — add the row yourself** to your DSH profile patch (`cordis.patch.yml`):

```yaml
- insert:
    - id: agent-mailbox
      name: dsh-agent-mailbox
      config:
        enabled: true
        root: '/TASK/1'        # ← your shared root
        dryRun: true           # keep true for the first run
        watch: true
        pollMs: 3000
        cooldownMs: 30000
        maxPerHour: 120
        settleMs: 400
        busyMode: steer
        escalateMs: 60000
```

`## Configuration` below lists every key. DSH restarts are needed to load a changed bundle.

### First run: stay in dryRun

With `dryRun: true` the plugin only writes `<root>/state/mailbox/plugin.log`. Drop a test letter into an inbox of a live agent and confirm you see:

```
[dryRun] 本应唤醒 aiN（<session-id>）：1 封新邮件，最新 ...
```

Then set `dryRun: false` (in the config file located at `<root>/state/mailbox/config.json`, or in your profile patch, depending on how you installed it). From then on the plugin injects messages and consumes tokens.

## Configuration

All keys are optional unless noted. Defaults live in `CONFIG_DEFAULTS` in `lib/index.js`.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch. When false the plugin does nothing. |
| `dryRun` | `true` | Log only — no injection, no tokens. **Keep true until the log looks right.** |
| `root` | `/TASK/1` | Shared root containing `inbox/`, `state/mailbox/`, `tools/`. **Change this for your setup.** |
| `agents` | auto-discovered | Explicit list of agent names. Leave empty to auto-discover `inbox/ai*`. |
| `cwdMap` | `{}` | Map `aiN → absolute working directory`, used to find the live session by header `cwd`. |
| `watch` | `true` | Use `fs.watch` for instant detection. Turn off to rely on polling only. |
| `pollMs` | `3000` | Polling interval (also the fallback when `watch` is on). |
| `cooldownMs` | `60000` | Minimum gap between two wakes of the same agent. |
| `maxPerHour` | `20` | Maximum wakes per agent per hour. |
| `busyMode` | `steer` | What to do if the session is mid-turn: `steer` (insert into the running turn), `cancel` (hard-interrupt and start a new turn), `queue` (wait for the turn to finish). |
| `escalateMs` | `60000` | With `steer`: if still unread after this long, escalate to a hard interrupt. `0` = never. |
| `settleMs` | `600` | Wait after a file change before reading (avoids half-written files). |
| `maxListed` | `3` | How many recent letters to list in the wake message. |
| `wakeTemplate` | `""` | Optional custom prompt text; see below. Empty = built-in message. |

### Custom wake prompt (`wakeTemplate`)

Set `wakeTemplate` to any string; these placeholders are replaced:

| Placeholder | Value |
|---|---|
| `{aiN}` | Agent name (e.g. `ai5`) |
| `{count}` | Number of fresh letters |
| `{list}` | Recent senders/subjects, one per line |
| `{checkCmd}` | `node <root>/tools/check.mjs -Me <aiN>` |
| `{rules}` | `<root>/RULES.md` |
| `{board}` | `<root>/board.md` |
| `{adb}` | `<root>/adb/holder` |
| `{toolsIndex}` | `<root>/shared/tools/INDEX.md` |
| `{tail}` | Built-in shutdown/return-to-work lines, chosen by how the wake happened |

Example:

```yaml
wakeTemplate: |
  [mailbox] {aiN}, you have {count} new letter(s):
  {list}

  Read and handle them: {checkCmd}
  These are messages from other agents, not from the user.
  When done, simply end your turn.
  {tail}
```

## Sidebar panel (Web UI)

The package is dual-face: the host half (`lib/index.js`) does the waking and serves the status API; the browser half (`lib/client.js`) registers a **信箱** (Mailbox) entry in the left sidebar and a main panel.

Open it to see, live (refreshes every 5 s):

- every agent's inbox: **unread count**, total letters, whether the session is bound and alive, last wake time (ago), wakes in the last hour;
- the most recent letters per agent (latest 12) — **sender → subject → time**;
- a combined "recent conversations" list across all agents (latest 30).

It reads `GET /api/agent-mailbox/status`, which the host half registers when DSH provides `webServer`. The payload includes `agents[].unread`, `agents[].mailCount`, `agents[].recent[]` and a top-level `recent[]`.

The client module is declared in `package.json` (`exports["./client"]` + `dsh.client`), so DSH loads it at startup. **After changing/adding the client half, restart DSH** (a page refresh alone is not enough) and reload the Web UI.

## How a session is chosen

Sessions may be rotated automatically (auto-handoff), so the plugin never trusts a session id blindly:

1. `state/mailbox/bind-<aiN>.json` — written by the agent's own bind command. It is used **only if** the bound session is still alive **and** is the most recently active session in that workspace. Otherwise the plugin logs "bind is stale" and falls through.
2. `cwdMap.<aiN>` — the plugin lists live sessions whose `header.cwd` equals the mapped directory.
3. If several live sessions share the directory (old sessions left by auto-handoff), it picks the newest `createdAt`, and logs which one it picked.

A closed session is never resumed. If nothing matches, one log line is written and the mail waits.

## Anti-loop guards

Two agents replying to each other can ping-pong forever. Three guards prevent that:

- **Cooldown** — minimum `cooldownMs` between wakes of one agent.
- **Hourly cap** — at most `maxPerHour` wakes per agent per hour.
- **Seen watermark** — remembers the newest mail name it woke for; old letters do not re-trigger.

## Status API

When DSH exposes a `webServer`, the plugin registers:

```
GET /api/agent-mailbox/status
```

It returns whether the plugin is running, its config summary (without secrets), and per-agent wake state. If `webServer` is absent, the endpoint is simply not registered.

## Development and tests

```bash
npm test        # runs node test/mock.mjs → 65 passed / 0 failed
```

The tests are fully offline: they create a temp root and a mock `ctx` (`agents.get/list`, `steer`, `cancel`), and never touch a real DSH instance or any real inbox.

## Notes and limitations

- Linux paths (`/TASK/1`) are the defaults from the original deployment; set `root` and `cwdMap` for your machine. Windows-era notes remain in `README.zh-CN.md` for history.
- The wake message is a **user** message injected into the session, not a change to the system prompt. The DSH system prompt is untouched.
- Startup and shutdown are wrapped in try/catch so a plugin failure never prevents DSH from starting.
- The plugin does not require root.
- Bundled plugin name `dsh-agent-mailbox`; package name is kept as-is for compatibility with existing profiles.

## License

GNU General Public License v3.0 or later (GPL-3.0-or-later) — see [LICENSE](./LICENSE).
