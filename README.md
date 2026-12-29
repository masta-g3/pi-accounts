# Pi accounts

[![CI](https://github.com/masta-g3/pi-accounts/actions/workflows/ci.yml/badge.svg)](https://github.com/masta-g3/pi-accounts/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

See remaining Codex and Claude Code quota in Pi's footer. Use `/accounts` to switch accounts or choose a default for new sessions.

```text
Codex ●1 ▰▰▰▰▱ 3h ▰▰▰▱▱ 5d · 2 ▰▰▰▰▰ 2h ▰▰▰▰▱ 6d  │  Claude 1 ▰▰▰▰▰ 4h ▰▰▰▰▱ 6d
```

Switching is manual. There is no automatic routing or failover. Optional [auto-resume](#auto-resume) continues a session on the same account after its limit resets.

## Install

```sh
pi install git:github.com/masta-g3/pi-accounts
```

Install [pi-claude-code](https://github.com/earendil-works/pi-claude-code) (recommended) or [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) separately to use Claude. Run `/reload` in an existing Pi session, or start a new session. Requires Pi 1.5.2 or later and Node 22.19 or later.

## Use

Run `/accounts`:

```text
Accounts
Codex ↔ Codex keeps the model · Claude uses its last model

→ ● personal@example.com · Codex 1    default · week 82% left
  ○ me@example.com · Claude 1         5h 98% left · week 89% left
  + Add Codex account                 Sign in through Pi

pro
5h 98% left · resets 20:20 (in 4h 47m)
week 89% left · resets Sat 06:00 (in 5d 14h)
Auto-resume: off · a to turn on
↑↓ · Enter use · d default · a auto-resume · l sign out · Esc close
```

- **Enter** switches to the selected account. Codex-to-Codex keeps the model ID.
- A cross-provider switch uses the last model used on that provider in the current session branch. If there is no valid model in history, choose one from a second list.
- **d** saves the account and resolved model as Pi's global default. It does not switch the current session.
- **a** turns [auto-resume](#auto-resume) on or off for all sessions.
- **l** starts sign-out guidance for the selected account. For Codex, it prepares Pi's `/logout` command and tells you which account to choose. For Claude, it tells you to run `claude auth logout` in a terminal. It never replaces a nonempty editor draft.
- **Add Codex account** prepares Pi's `/login` command. The extension does not add Claude logins.
- Model scope applies to session switching. Enable excluded models in `/scoped-models`.

Pi's `openai` ChatGPT plan-sharing login cannot read quota. To see bars while chatting on `openai`, also run `/login openai-codex` with the same ChatGPT account. With exactly one Codex account, it is marked active while chat uses `openai`. With more than one, no account is marked, because the `openai` token does not identify its account.

The first Codex account uses `openai-codex`. Added accounts use `openai-codex-account-2` and later IDs. Claude uses the `claude-code` provider from pi-claude-code, or `claude-bridge` when only pi-claude-bridge is installed. If both are installed, /accounts shows the one the session is using, otherwise `claude-code`. Both use the single login managed by Claude Code, including `PI_CLAUDE_CODE_CONFIG_DIR` or `CLAUDE_CONFIG_DIR`. Multiple Claude logins are not supported because Claude Code uses one process-wide config directory.

## Auto-resume

Auto-resume is off by default. Press **a** in `/accounts` to turn it on or off. The setting is global: it is saved in `<Pi agent dir>/pi-accounts/config.json` and applies to every TUI session, including tmux subagents that load this package.

When a response ends in an error, the extension takes a new quota reading for the active account. If its 5-hour or weekly limit is exhausted, the session waits for the latest exhausted window to reset. If only its credit limit is exhausted, it waits for that reset, which can be weeks away. It then waits another one to two minutes and sends:

```text
Continue where you left off. The usage limit has reset.
```

A notice shows the local resume time, and the footer shows it as `↻ 14:21` while the session waits.

- Other errors, such as short throttles or server errors, are not resumed. Pi's own `retry` setting handles transient failures.
- Typing a message, switching model or account, turning auto-resume off, or ending the session cancels the wait. Nothing is sent if the session is busy or a different login is active at the reset time.
- Auto-resume never switches account or model and never spends `↻` reset credits.
- After 3 automatic resumes in a row that hit the limit again, it stops until a response succeeds or you send a message.
- The wait lives in the running Pi process. A restart or `/reload` drops it. Headless sessions do not auto-resume.

## Read the bars

Each five-cell bar shows remaining quota, followed by the time until that limit resets: `▰▰▰▰▱ 3h`. Accounts with a 5-hour and a weekly limit show two bars, 5-hour first. A Codex credit limit, used by some ChatGPT business plans, adds a last bar. Accounts with one limit show one bar. Select an account in `/accounts` to see the exact local reset time.

- `●` marks the active account. Inactive accounts are dimmed. No account is marked when another provider is active.
- Bars turn amber at 25% or less. Exhausted limits show a red reset countdown.
- `↻2` after a Codex account means it has 2 rate-limit resets available. It is hidden when there are none.
- `·····` means loading. `?????` means a window needs a fresh reading. `~` marks stale data.
- `⚠` replaces the bars when an account has no quota reading, for example after its login expired. Open `/accounts` to see the reason.
- Narrow panes keep the active account, or the first account when neither is active, and show `+N` when space allows.

Quota refreshes every five minutes while the TUI is open. Reset windows are checked within 30 seconds. Claude quota is force-refreshed within 60 seconds after a Claude response. Requests have an eight-second deadline and do not block switching.

## Hub integration

When [pi-agent-hub](https://github.com/masta-g3/pi-agent-hub)'s state directory already exists, TUI sessions publish usage snapshot v1 files for its quota header and Usage view. Set `PI_AGENT_HUB_DIR` to use a custom Hub state directory; otherwise it is `<Pi agent dir>/pi-agent-hub` (normally `~/.pi/agent/pi-agent-hub`). The extension does not create that state directory. Without it, no snapshots or history cache are written. Headless sessions do not publish.

- `usage/pi-accounts-limits.json` contains account labels (`Codex 1`, `Claude 1`), plans, quota windows, reset credits, last successful reading times, and quota errors. Account discovery and quota changes update it after a one-second debounce. A failed refresh retains the previous windows and their original freshness time. The file is also a ledger shared by all sessions: a session reuses any reading or failed attempt from the last five minutes (one minute after a Claude response) instead of requesting quota itself, and a write never replaces a newer reading with an older one. Each entry carries a short hash of the login so a replaced login does not reuse it. Claude has one entry (`claude`), whichever Claude provider each session uses.
- `usage/pi-accounts-history.json` contains daily provider/model totals, the last seven days of hourly totals, and daily project totals with session counts. History starts indexing ten seconds after session start, checks every five minutes, and schedules a coalesced check sixty seconds after a response ends. Concurrent sessions share a lock and skip checks completed within five minutes. A session takes over the lock when its owner has exited or has made no progress for ten minutes.

History reads Pi's JSONL session logs without changing them. For Pi's standard per-project session directories, it scans all of `<Pi agent dir>/sessions`; an explicit custom session directory is scanned on its own. Appended logs are read incrementally. Rewritten, truncated, and removed logs are reconciled on the next check. Copied history in forks is excluded. Snapshots are written with a temporary file and atomic rename, so Hub never sees half a JSON document.

Recorded cost comes from the logs. The API-equivalent estimate uses recorded positive cost where available, or Pi's current model price catalog for zero-cost subscription usage. Models without a matching price keep their token totals and have a `null` estimate. Cache savings estimate the difference between cache-read and ordinary input prices. **Estimates are not your subscription bill.** Changing the price catalog or local time zone rebuilds the scanned history. Oldest days are omitted if the snapshot exceeds its row limits or 16 MiB.

The local aggregate cache and coordination files live under `<Pi agent dir>/pi-accounts/`: `usage-index.json`, `usage-index-state.json`, and `usage-index.lock` while indexing. Neither snapshots nor the cache contain account emails, credentials, or conversation text. They do include provider/model IDs; history also includes absolute project paths and the scanned session root. Treat these files as local usage data when sharing bug reports.

## Limits and privacy

- Quota endpoints are undocumented. A quota failure does not prevent account switching.
- Codex tokens are resolved through Pi and sent only to ChatGPT's usage endpoint.
- Claude credentials are read from the macOS keychain or `<CLAUDE_CONFIG_DIR>/.credentials.json`. The access token is sent only to `https://api.anthropic.com/api/oauth/usage`.
- This extension never refreshes or writes Claude credentials. Run Claude Code when its login expires.
- Account emails appear in the picker and notifications, not in the footer.
- The picker is TUI-only. Headless sessions do not poll quota.
- Pressing **d** writes Pi defaults. Pressing **a** writes `<Pi agent dir>/pi-accounts/config.json`. The extension never writes credentials. With Hub enabled, it writes the quota/history snapshots and aggregate cache described above.
- Codex account aliases appear in Pi's model selector. Extensions that match provider IDs, such as `pi-openai-fast`, need the added IDs in their own configuration.
- Do not combine this package with an automatic Codex account router.
- Pressing **l** does not edit credentials directly. Codex sign-out uses Pi's native `/logout`; Claude sign-out stays in the Claude CLI.

Do not attach credentials, tokens, or unredacted account screenshots to bug reports.

## Development

```sh
git clone https://github.com/masta-g3/pi-accounts.git
cd pi-accounts
npm ci
npm run check
npm test
```

```text
src/
  index.ts      Command, session events, discovery, refresh and auto-resume timers
  accounts.ts   Account data, quota parsing, history, and scope checks
  claude.ts     Claude Code credential and identity discovery
  provider.ts   Codex account provider delegation
  quota.ts      Codex and Claude usage requests and cancellation
  monitor.ts    In-memory snapshots and shared requests
  resume.ts     Auto-resume setting and reset scheduling
  snapshot.ts   Hub quota contract, shared quota ledger, and atomic JSON publishing
  history.ts    Incremental session index, pricing, rollups, and coordination
  status.ts     Grouped footer bars and responsive layout
  picker.ts     Account and model selection UI
test/           Isolated tests with synthetic credentials and responses
```

## Credits and license

Design reference: HenryQW's [pi-multi-codex](https://github.com/HenryQW/pi-harness/tree/main/deprecated/pi-multi-codex). Switching in this package remains manual.

[MIT](LICENSE).
