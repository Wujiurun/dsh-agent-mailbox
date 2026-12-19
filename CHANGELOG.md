# Changelog

## 0.7.0 — 2026-12-19

- **Web UI: sidebar "Mailbox" entry + main panel** (`lib/client.js`): live per-agent inbox status (unread count, bound/live session, last wake, recent letters) and a combined recent-conversations list.
- Status API now also returns `agents[].unread`, `agents[].mailCount`, `agents[].recent[]`, and top-level `recent[]`.
- `package.json` gains `exports["./client"]` and `dsh.client` (`platform: web`, `immediately: true`).

- Renamed project from `dsh-jiaoliu-mailbox` to **`dsh-agent-mailbox`** (plugin id `agent-mailbox`, log prefix `[agent-mailbox]`, status API `/api/agent-mailbox/status`).
  Old repo URL redirects on GitHub. No functional change.

## 0.6.0 — 2026-12-19

- License changed to GNU GPL v3.0 or later (GPL-3.0-or-later).

- **Wake prompt is now configurable**: new `wakeTemplate` config option with placeholders
  `{aiN} {count} {list} {checkCmd} {rules} {board} {adb} {toolsIndex} {tail}`; empty means built-in text.
- Packaging for open-source release: `LICENSE` (GPL-3.0-or-later), English `README.md`, Chinese `README.zh-CN.md`,
  `CHANGELOG.md`, `.gitignore`, `scripts.test` in `package.json`.
- Test hygiene: clear the temporary ai5 inbox before case 14 so stale fixtures no longer make it wake twice.
- New test case 27 covers `wakeTemplate` placeholders.
- Tests: 65 passed / 0 failed (`node test/mock.mjs`).

## 0.5.0 — 2026-12-05

- Linux rebuild: default root `/TASK/1`; wake command now `node <root>/tools/check.mjs -Me <agent>`.
- `fs.watch` real-time watch with polling fallback (`watch`, `pollMs`, `settleMs`).
- Busy-session handling: `busyMode` = `steer` | `cancel` | `queue`, `escalateMs` for interrupting stuck turns.
- Session resolution: explicit `bind-aiN.json` (only if the bound session is the most recently active one in its workspace),
  otherwise `cwdMap` + newest-created session.
- Status web API: `GET /api/jiaoliu-mailbox/status`.

## 0.4.x and earlier — Windows era

- Original Windows implementation at `E:\jiaoliu` with `.cmd` tools; see `README.zh-CN.md` history section.
