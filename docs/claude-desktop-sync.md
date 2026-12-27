# Claude desktop sessions in every account

`baton desktop` keeps the Claude desktop app's Code-tab sidebar the same in every Claude account signed in on this Mac, the way Codex lists every local session whichever account is logged in. It is opt-in and macOS-only.

## Why sessions disappear when you switch account

Claude Code writes every conversation to `~/.claude/projects/<project>/<session-id>.jsonl`. Those transcripts are shared by all accounts, and `claude --resume` opens any of them. The desktop app's sidebar is a separate index: one small JSON record per session in

```
~/Library/Application Support/Claude/claude-code-sessions/<accountUuid>/<orgUuid>/local_<id>.json
```

The app reads only the signed-in account and organisation's folder, and reads it only when it starts or switches account. Switching account hides the other sessions; it deletes nothing.

Codex has no such split: its sessions are files named by date and id, its index is rebuilt from those files, and logging out deletes only the credentials. `baton desktop` gets the same result by keeping a copy of each record in every account's folder.

## What a sync does

Every minute (or when you run `baton desktop sync`):

1. It finds the real account folders: those holding sessions, or that Claude loaded and kept (from `~/Library/Logs/Claude/main.log`). A folder Claude passed through for a second during a switch is ignored, and nothing runs in the ten seconds after a switch.
2. For each session it takes the most recently saved copy, and copies it into every account folder that lacks it. The copy keeps the title, folder, worktree, model, permission mode and archive state, and drops what belongs to the account that created it: connectors (`remoteMcpServersConfig`, `enabledMcpTools`), Remote Control links (`bridgeSessionIds`, `remoteControl*`), scheduled tasks, cloud and environment links. Fields a later Claude version adds whose names look account-bound are dropped too.
3. An older copy in a folder Claude has not loaded is brought up to date (a rename, an archive), keeping that account's own connector and Remote Control fields.
4. A session deleted in one account (`deleted_<id>` newer than every copy) is hidden in the others: each copy moves to `~/.baton/desktop-sync/quarantine/` and the same `deleted_<id>` marker is written next to it.

It never modifies or removes a file in the folder Claude has loaded (it only adds new ones there), never touches a record Claude saved in the last ten minutes, never follows a symlink, and never reads, moves or deletes a transcript. Writes go to a temporary file renamed into place, so Claude never reads a partial record; a record Claude rewrote in the meantime is left as Claude wrote it.

A session is not copied while its transcript was written in the last minute (a turn is running), when its transcript is gone, when its worktree no longer exists, or when it is an SSH, WSL or cloud session.

A run started by a scheduled task is copied once it finishes a turn, or once someone writes in it (`scheduledRunContinued`). Until then, or when it ends on an error such as a usage limit, it stays in the account whose task it is, where Claude lists it under Scheduled: copied, it would lose that link and show as an ordinary, empty thread in every other account, one more per run. Copies that already exist are still kept up to date, so archiving a run hides them.

SSH sessions can be copied too: add `"sshSessions": true` to `~/.baton/desktop-sync/options.json`. Their transcript and worktree stay on the host, so the copy keeps `sshRemoteTranscriptPath` and is not checked against this Mac's disk. It leaves behind `sshRemoteProcessId` and `sshReattach`, the link to the process the first account started on the host: the account you switch to starts its own process from the same transcript, under its own login. That process from the first account stays on the host, idle, until Claude ends it. If you message the same session from two accounts, both processes would answer from their own memory, so it is off by default. Turn it on when only one account at a time drives a session, or when the host makes sure one process per session runs turns (for example a `UserPromptSubmit` hook that refuses a prompt while another process of the session is working).

## Use

```bash
baton install            # the background job runs batonpass through ~/.baton/bin/baton
baton desktop status     # account folders and what the next sync would do
baton desktop enable     # back up the session list, sync once, then every minute
baton desktop sync       # run one sync now (--dry-run shows it without writing)
baton desktop disable    # stop the background job
baton desktop flat on    # sessions at the top level, not nested under their parent
baton desktop purge      # list deleted sessions' leftover files; --yes removes them
```

A command run by hand waits for a background sync that is still running, up to three minutes.

`enable` copies `claude-code-sessions` to `~/.baton/desktop-sync/backups/<time>/` first, then installs the LaunchAgent `~/Library/LaunchAgents/batonpass.desktop-sync.plist`. `disable` and `baton uninstall` unload and remove it; copies already made stay, and Claude shows them like any other session. `baton doctor` reports whether the sync is on and whether it logged errors (`~/.baton/logs/desktop-sync.err`).

## What to expect

- Copies appear the next time you switch to that account. A brand-new account's sidebar fills in after you switch away from it and back once.
- Resuming a session under another account works and is billed to that account. Connectors the new account lacks are reported to the model as unavailable, Remote Control starts a fresh link without the earlier history, and extended thinking written under another organisation cannot be reused, so the first reply rereads the session at extra cost.
- Deleting a session hides it everywhere but frees no disk space: while another account still lists a session, Claude keeps its transcript instead of deleting it. It stays resumable with `claude --resume <id>`.
- Opening the same session in two accounts at once makes two Claude processes write to one transcript. Finish in one before continuing in the other.

## Removing deleted sessions for good

While another account still lists a session, Claude keeps its conversation file when you delete it, and batonpass then hides the other copies instead of deleting them. So a deleted session still takes disk space and can still be resumed with `claude --resume`.

```bash
baton desktop purge         # lists the deleted sessions whose files are left, and their size
baton desktop purge --yes   # removes them for good
```

A conversation is listed only when Claude marked it deleted (a `deleted_<id>` file) and no account, archived sessions included, still lists it. A running session or a file written in the last ten minutes waits. Removing takes the transcript, its folder (subagents, tool results), Claude's own markers and batonpass's hidden copies; it touches nothing outside `~/.claude/projects` and `~/.baton/desktop-sync/quarantine`. It can't be undone: the session can no longer be resumed or searched in its transcript.

## A flat sidebar (Claude desktop 2.37 and later)

Claude desktop 2.37 nests a session under the session it came from: side sessions, hand-offs and linked forks. To get the flat list back:

```bash
baton desktop flat on
```

Claude has its own flag for a session cut loose from its parent, `lineageDetached` (it sets it when a parent is deleted), and shows such a session at the top level. With flat mode on, every sync sets that flag on each session that has a parent, in every account folder (the one Claude has loaded included), and on the copies it makes. Nothing else in the record changes, the file keeps its modification time, and running sessions and records saved in the last ten minutes wait for a later run. Claude reads its session files only when it starts or switches account, so the account open in Claude shows the change after you quit and reopen Claude (⌘Q) or switch account.

A detached session no longer reports back to the session that started it, and Claude's tools no longer list it in that session's family. For finished sessions that changes nothing.

`baton desktop flat off` removes the flag again, but only from the sessions batonpass detached (listed in `~/.baton/desktop-sync/detached.json`). Sessions Claude detached itself stay as they are: Claude marks those with `lineageDetachedBy` (you or an agent moved the session to the top level) or `spawnedFrom.deletedParent` (its parent was deleted). Until its next restart or account switch, Claude keeps the flat flag in memory for the account it has open and writes it back each time it saves one of those sessions (every turn). So batonpass keeps its list after `flat off` and re-attaches every copy Claude writes back that way, in every account folder; it drops a session from the list only once Claude has detached it itself.

## The same folder order in every account

Claude saves the order of the folder groups in the sidebar per account (`code-projects-order.<account id>` in
`~/Library/Application Support/Claude/claude_desktop_config.json`) when you drag a folder. An account where you never
dragged anything shows Claude's default order, so the folders looked shuffled after each switch.

batonpass keeps one order, yours, in `~/.baton/desktop-sync/projects-order.json`, and gives it to every account. The
first time, it takes the order of the open account (else the one that lists the most folders). After that it changes
only when you drag a folder in an account that shows it: the watcher records each drag as Claude saves it, and folders
that account does not show keep their place. A change of more than one folder at once is not a drag, so an order Claude
wrote itself is never copied to the other accounts.

Claude keeps its preferences in memory and writes them back whole, so a change made while it runs is lost at its next
save. The order is therefore written only while Claude is closed: the watcher checks every half second whether Claude
still runs and writes in the moment after it quits. Claude reads the order for every account at its next launch.

An account switch does not keep it. When you sign out, Claude's own code drops the saved folder order of every account,
so the next account shows A→Z until you quit and reopen Claude.

batonpass changes nothing else in that file. It writes it back only if a round trip gives the same bytes (Claude's own
two-space format), never while Claude runs, and never over a version Claude saved after batonpass read it.

```sh
baton desktop order --dry-run   # what would change
baton desktop order             # write it now (only while Claude is closed)
```

## Browser tabs and cookies

Signing out of Claude closes every tab in every session's built-in browser, and empties the browser's cookie jar, which all sessions share. Claude keeps those tabs only in memory, also closes them after 30 idle minutes, and offers no way for another program to reopen them. So batonpass cannot put them back the way it puts back sidebar records.

What it does instead: when a Claude Code session resumes, the SessionStart hook adds the pages that session's agent had open, newest first. It rebuilds the list from the agent's own browser calls in the ledger (the last 14 days, at most 8 pages), after reading any turn the switch cut short. Continue the session, for example with "reopen your tabs", and the agent reopens the ones the work needs. Pages you opened yourself are not in the transcript, so they are not listed. This needs only the hooks (`baton install`), not `baton desktop enable`.

Cookies come back through Claude's own Chrome import, which refills the jar from Chrome after you sign in. A site you signed into only inside the built-in browser has to be signed into again; signing into it in Chrome as well makes it survive the next switch. batonpass does not copy the cookie jar: that would mean keeping a second copy of every web login and replacing a database Claude keeps open.

## Limits

This relies on how Claude desktop stores its sidebar, which is undocumented and was checked against Claude desktop 2.26454 (October 2026). If an update changes it, `baton desktop disable` stops the job; the backup restores the previous state.
