# Changelog

All notable changes follow [Semantic Versioning](https://semver.org/).

## Unreleased

- A scheduled task's run that fails or has not finished is no longer copied to the other accounts. The copy lost its link to the task, so it showed there as an ordinary thread: a task that runs every 30 minutes and fails at a usage limit left an empty row per run in every account. A run that finishes a turn, or that someone carries on, is still copied, and existing copies still follow when a run is archived.

## 0.3.8

- The folder groups of the Code-tab sidebar are in the same order in every account. Claude saves that order per account (`code-projects-order.<account>` in `claude_desktop_config.json`) when you drag a folder, so other accounts showed their own or the default order after a switch. Claude keeps its preferences in memory and writes them back whole, so batonpass writes the order only while Claude is closed: the watcher checks every half second whether Claude still runs and, once it has quit, gives every account your order. Claude reads it for every account at its next launch. Your order changes only when you drag a folder in an account that shows it: the watcher records each drag as Claude saves it, and folders that account does not show keep their place. An order Claude wrote itself, such as the A→Z order after a switch, is never copied to the other accounts. An account switch does not keep it: when you sign out, Claude's own code clears the saved folder order of every account (it drops the `persisted.code-projects-order.*` keys from its storage), so after a switch the sidebar falls back to A→Z until Claude is next quit, when the watcher writes the order back. `baton desktop order [--dry-run]` does the same by hand, `status` shows it, and the minute sync is a fallback.
- The watcher no longer lists every session folder each time Claude re-saves a record it already knows (many times a minute): only a record file it has not seen starts a pass, and a rescan every minute (was 15 seconds) catches anything missed. It also looks at each account folder's own timestamp every half second, because macOS delivers file events many seconds late when its event service is overloaded. On a Mac with 11 accounts and about 32,000 records this took the watcher from about 10% CPU to under 1%. A session counts as waiting for its transcript only if it was created, not merely saved, in the last minute.
- The creates-only pass no longer opens every copy of the old sessions it can never copy (their transcript is gone) each time it runs. It opens the newest copy only, remembers what decides the matter until that file changes, and lists the transcripts once instead of searching every project folder for each session. On that Mac, where one account lacks 1,783 such sessions, a pass went from 19,545 records and 34 seconds to none and 0.3 seconds, so a new session no longer waits behind it.
- The full pass reads one session's copies at a time instead of holding every record in memory: 583 MB became 221 MB with about 33,000 records, with the same result.
- The watcher runs at normal priority (`ProcessType` Interactive in its LaunchAgent). Without it, launchd limits an agent's CPU and disk priority: on a Mac that was swapping heavily, listing the account folders could take 3.6 seconds instead of 0.03, and a new session reached the other accounts after 31 to 41 seconds; at normal priority the next one took 1.3 seconds. Run `baton desktop enable` again to rewrite the LaunchAgent.

## 0.3.7

- A new session reaches every account within about a second. `baton desktop enable` now also installs `batonpass.desktop-watch`, a long-running agent (`baton desktop watch`) that watches the session folders and runs a creates-only pass: it lists each folder, opens only the records of sessions missing from some account, and applies the same rules as the full pass (eligibility, worktree, deletions). `baton desktop sync --creates-only [--dry-run]` runs that pass by hand; `status` shows whether the watcher runs, and `disable` removes both agents.
- A session missing from a folder is created even while it is busy.
- The watcher looks again every half second while a new session waits for Claude to write its transcript (Claude writes the record first and the transcript up to about a second later), so such a session no longer waits for the next folder change or the 15-second rescan (#35).
- The full pass lists tombstones once and reads one only when asked about its id, and re-reads the list of sessions it un-nested just before saving it.

## 0.3.6

- `baton desktop flat off` keeps the tree. Claude holds the flat flag in memory for the account it has open until its next restart or account switch, and writes it back each time it saves one of those sessions; batonpass used to forget a session once it had re-attached it, so busy sessions went flat again in every account. It now keeps its list and re-attaches every such write-back.
- `flat off` no longer re-attaches a session Claude detached itself after batonpass did: one with `lineageDetachedBy` (moved to the top level by you or an agent) or `spawnedFrom.deletedParent` stays detached, and batonpass forgets it.

## 0.3.5

- Desktop sync: `"sshSessions": true` in `~/.baton/desktop-sync/options.json` also copies the sessions Claude runs on a host over SSH, so they show in every account like local ones. The copy keeps the host transcript path and drops the link to the first account's process on the host; off by default (see docs/claude-desktop-sync.md). `baton desktop flat` now keeps the other settings in options.json.
- The background sync reads only the lines Claude added to its log since the last run, instead of the whole 10–20 MB every minute. On a Mac short of memory the full read made each run take over a minute.
- `baton desktop purge`, `sync`, `enable` and `flat` wait for a running background sync (up to 3 minutes) instead of stopping with "A sync is running".

## 0.3.4

- `baton desktop purge [--yes]`: lists, then with `--yes` removes, the conversation files of sessions deleted in Claude desktop that no account lists any more (Claude keeps them while another account's copy claims them). Running sessions and files written in the last ten minutes wait; nothing outside `~/.claude/projects` and batonpass's quarantine is touched.

## 0.3.3

- Flat sidebar: the `lineageDetached` flag is now also set in the folder Claude has loaded (idle sessions only), so quitting and reopening Claude right away is enough to see the open account flat. Claude reads its session files only at start-up and account switches; if it saves a session again from memory, a later run sets the flag again.

## 0.3.2

- `baton desktop flat on|off`: Claude desktop 2.37 nests sessions under the session they came from; flat mode sets Claude's own `lineageDetached` flag on each session with a parent, so the sidebar lists them at the top level again. It changes no other field, keeps the file time, waits for running sessions and recent saves, and changes the account open in Claude once you switch or quit Claude. `flat off` re-attaches only the sessions batonpass detached.
- With Claude quit, the sync also updates the folder Claude had loaded last.
- Copies no longer carry the per-session state Claude desktop 2.37 added (`pendingSystemReminder`, `interruptedAwaitingPerson`, `lastTurnCutShort`).

## 0.3.1

- A resumed Claude Code session is told which pages its agent had open in Claude desktop's built-in browser (from its own browser calls, last 14 days, at most 8), because Claude closes those tabs when the account changes and after 30 idle minutes. The SessionStart hook first reads any turn the switch cut short.
- `baton desktop enable` no longer prints "Boot-out failed: 3: No such process" the first time: it asks launchctl to unload the background job only when one was installed before.

## 0.3.0

- `baton desktop` (macOS, opt-in): keeps Claude desktop's Code-tab sessions visible in every Claude account signed in on the Mac. `enable` backs up the session list and installs a LaunchAgent that syncs every minute; `status`, `sync [--dry-run]` and `disable` complete it. Copies drop connector, Remote Control, scheduled-task and cloud fields; deletions spread as hidden, quarantined copies; transcripts are never touched. See `docs/claude-desktop-sync.md`.
- `baton doctor` reports whether the desktop sync is on and whether it logged errors; `baton uninstall` also stops it.

## 0.2.2

- `baton inbox` run inside Codex or Claude Code prints messages in the same `<baton-messages>` data framing as the hooks, so message text reaches the agent as relayed data rather than bare text. In your own terminal it is still a plain list.
- `docs/waking-idle-agents.md`: what `codex queue` does to idle, busy, closed and unknown Codex sessions, and the agreed plan for waking an idle agent (not built yet).

## 0.2.1

- `baton install` no longer reports "inline [hooks]" in Codex's config.toml when that file only holds Codex's own hook trust records (`[hooks.state."…"]`).

## 0.2.0

- Messages between agents: `baton send` queues a short message for the other agent (or from you) in the same project; `baton inbox` lists them and `--ack` marks them read.
- Delivery through new `UserPromptSubmit` and `PostToolUse` hooks and the existing `Stop` hook, for both Codex and Claude Code. Each message is delivered once, framed as data from another agent, never into a subagent, and `Stop` forces at most one continuation per turn.
- `baton-message` skill for both tools.
- `baton doctor` compares installed hooks with the ones this version needs, so an upgrade without `baton install` is reported.
- `baton install` puts its hooks back at the same position among yours on a reinstall; Codex keys hook trust by position.
- The Codex reader skips Stop-hook continuations (`<hook_prompt>`), which are not user prompts.
- Ledger schema 3 (new `messages` table, added in place). Earlier versions refuse to open it.
- The Codex reader no longer records scheduled heartbeats (`<heartbeat>`) or opened app pages (`<external_codex_apps_open_page>`) as user prompts, nor any user message whose Codex `content_item_kinds` all mark harness context. Rows already in the ledger are not rewritten.

## 0.1.0

- Codex and Claude Code transcript readers, incremental and read-only.
- Secret redaction before storage; tool outputs are never stored.
- SQLite ledger with full-text search and atomic, numbered snapshots.
- `SessionStart`, `Stop` and `PreCompact` hooks for both tools; `baton install` / `uninstall`.
- `recent-dialogue` selection by default; opt-in `jev-select`; experimental `jev.rules`.
- `baton status | show | ingest | search | note | resume | doctor | eval`.
- Recall evaluation with 8 cases and 64 probes, and a published scorecard.
