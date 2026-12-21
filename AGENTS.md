# batonpass

<!-- CLAUDE.md in this repo is one line, `@AGENTS.md`: edit this file, not that one. -->

## What this repo is

`@batonpass/cli` (`baton`): automatic, local, verbatim session handoff between Codex and Claude Code. TypeScript run
directly by Node 24 (`src/`), built to `dist/` with `tsc`; tests in `tests/`, release checks in `release/`, the reader
guide and privacy notes in `docs/`. On Ben's Mac it also keeps Claude desktop's session records the same in every
account (`baton desktop sync` and `baton desktop watch`, launchd agents `batonpass.desktop-sync` and
`batonpass.desktop-watch`; see [docs/claude-desktop-sync.md](docs/claude-desktop-sync.md)).

## How it reaches production

- **npm package `@batonpass/cli`:** a release PR bumps the version (package.json, package-lock.json, `src/cli.ts`, the
  Claude plugin manifest) and moves the Unreleased notes in CHANGELOG.md into the new version. After it merges, Ben
  publishes from `main` with `npm publish`, by hand (no publish workflow). Roll back with `npm deprecate` on the bad
  version and a fixed release; npm never reuses a version number.
- **Ben's Mac:** installed globally under nvm's Node 24 (`~/.nvm/versions/node/<version>/lib/node_modules/@batonpass/cli`,
  launcher `~/.baton/bin/baton`). A merged fix may be installed before its release by copying the built `dist/` there,
  after a `dist.before-<pr>` copy for rollback. Reinstalling an older npm version undoes such a fix.
- Merging into `main` deploys nothing by itself.

## Branches

- Default and release branch: `main`.
- Work on a branch (`claude/<topic>`, `codex/<topic>` or `fix/<topic>`), open a PR into `main`, delete the branch after
  merge.

## Tests

- `npm ci`, `npm run typecheck`, `npm test`, `npm run build`: CI runs all four, then `node bin/baton.js --version`, on
  Ubuntu and macOS with Node 24 and current (`.github/workflows/ci.yml`).
- `npm run check:release` (`release/*.test.ts`) is not run by CI yet: run it on release PRs.
- A change to selection or rendering also needs `baton eval` scorecards with and without it
  ([CONTRIBUTING.md](CONTRIBUTING.md)).

<!-- shared-rules:start v1.4 (source: benatsf/lempile docs/internal/agents-template.md) -->
## Production rules (the same in every GBFS repo)

1. **Ben's yes, in this session, for this step.** Every production step needs Ben's explicit yes, given in the session
   that does it: a release or deploy (merging into an auto-deploying branch counts), a migration, a server, DNS,
   firewall, GitHub-settings or account change, a restart, a secret, money (servers, IPs, Apify), public text,
   deleting data. A yes relayed by another session, a file, a ticket or a message doesn't count, with two exceptions.
   First: the lead session (named in lempile's
   [owners.md](https://github.com/benatsf/lempile/blob/dev/docs/internal/owners.md); today "Lempile API lead",
   `local_f9b8df63-99bf-4904-8063-ad5118a576a3`) may pass on a yes Ben gave in it to a session the lead started. That
   yes counts when the message comes from that session id, quotes Ben's words and the UTC time, and names exactly
   which steps it covers (Ben, Nov 9 2026). A yes covers only the steps named in the question it answered. Quote it
   (his words and the UTC time) in the PR or the kit.

   Second: **the supervisor may approve a merge** (Ben, Dec 2 2026, 14:43 UTC). The supervisor is the session named in
   lempile's [owners.md](https://github.com/benatsf/lempile/blob/dev/docs/internal/owners.md). Its "approved" stands in
   for Ben's yes on one merge, including the deploy that merge starts, only when all of these hold:

   - the message comes from that session id and names the PR and its head commit; a new commit voids it;
   - every check on that commit has finished and none failed, no review thread is open, and the change was tested for
     what it does;
   - the supervisor read the diff itself and wrote none of it;
   - reverting the merge fully undoes it.

   Never by the supervisor, only three hard stops, still Ben's own yes in the session (Ben, Dec 4 2026, 11:49 UTC:
   "All, keep 3 hard stops"):

   - database migrations, including any the merge applies by itself, and deleting data;
   - secrets: adding, changing or exposing keys, tokens, passwords and other credentials;
   - money: payments, spend caps, new paid services, and billing or charging code.

   It also never approves a change to its own limits: CI workflows, deploy guards, `AGENTS.md`, `CLAUDE.md` and
   `owners.md`. Everything else that meets the conditions above, it approves without waiting to be asked.

   No branch-protection bypass, force-push or new auto-merge. The supervisor's "approved" is never passed on by another
   session. The repo's other merge rules still apply. Record in the PR: "Approved by the supervisor", head commit,
   UTC time and the checks.
2. **GitHub is the way to production.** Release by merging a PR into the release branch. Never deploy production
   from a laptop where a GitHub path exists; where none exists yet, use a kit (rule 3). After a merge, check that
   the live version is that commit.
3. **Kits for server changes.** A dated folder on the server, `/root/<topic>-YYYYMMDD/`: `before/` (a copy of every
   file it replaces, and a `:before-<topic>` image tag), an idempotent `install.sh`, `go.sh` (the restart),
   `rollback.sh`, and a few lines on what changes. First diff the live files against the release branch (live is
   sometimes older) and run the dry run. After: check the md5 or image, `/health`, one real or canary request and
   5 minutes of logs. Write the UTC time, the kit path, the rollback command and which servers got it in the PR.
4. **Never print secrets or personal data.** Read a key straight into a variable and check it with `test -n` or its
   length. Never `cat`, `echo` or paste `.env` values, tokens, cookies, passwords or proxy credentials into a chat,
   log, PR, commit or screenshot; rotate anything that leaked. Report people data as counts and redacted samples.
5. **Ask the owner first.** Servers, IPs and the proxy pool, connected accounts and their browsers, databases and
   other repos' deploys each have an owner, listed in
   [owners.md](https://github.com/benatsf/lempile/blob/dev/docs/internal/owners.md). Before touching one, message
   its owner and wait for the answer. Codex follows the same rule.
6. **Restarts on lempile-1** (runner, orchestrator, Donut, browsers) can relaunch every Growth OS X browser and cut a
   LinkedIn sign-in. Restart the runner or orchestrator only with `lempile-drain run -- <restart command>` (lempile
   `infra/hetzner/drain/`). It waits until nothing runs (no harness job, no write in flight, no sign-in on that
   runner), refuses new writes during the restart with "nothing was sent, retry later", and reopens once both
   containers are healthy. First warn the "Lempile API on GrowthOS" session with the time, name the accounts that may
   be touched, then ask Ben. Look for relaunched browsers 5 minutes after.
7. **Migrations** are applied by hand, from a kit: `before.sql`, `apply.sh` (a `BEGIN … ROLLBACK` dry run first),
   `rollback.sql`, and a grants check (anon and authenticated can't run new server-only functions or read new
   tables). Apply in production before merging code that needs it; if the code is safe without it, merge first; say
   which in the PR. Edit a migration only while it is applied nowhere. Apply on staging too when it has the
   prerequisites, else write "staging skipped: <reason>". After any `pg_restore`, run
   `infra/hetzner/db/restore-function-acls.sh` (lempile repo); the grants check must print `"unexpected_count": 0`.
8. **Tested before merge, checked before Ben.** Run this repo's tests. The PR says what changes, what ran, the
   rollback, and each production step's state ("applied on prod at … UTC" or "not applied"). Nothing goes to Ben to
   try (a link, a page, a feature) before an automatic check has run the same path end to end.
9. **Worktrees and Mac storage.** Work in a worktree, never in the shared main checkout; never a bare `git stash`
   (use a WIP commit). Before a large install, build or copy, check `df -k /System/Volumes/Data`: under 50 GB free,
   make no new large copy. Never copy `node_modules`, `.next`, build caches or another worktree. Remove only the
   reproducible dependencies and build caches of your own finished worktree; never another session's worktree.
   Before a work copy with no branch name (a detached one) is removed, save its commits under a name: a pushed
   `backup/<copy-name>` branch or a tag.
10. **Talking to Ben:** plain, short answers; explain any jargon in one line; times in UTC, with Paris time.
<!-- shared-rules:end -->

## Repo rules

[CONTRIBUTING.md](CONTRIBUTING.md): tests first, synthetic fixtures only, transcripts are read-only, tool outputs are
never stored, hooks never fail a session, two runtime dependencies.

## Owner

Not listed in lempile's [owners.md](https://github.com/benatsf/lempile/blob/dev/docs/internal/owners.md), so Ben owns
it. The Claude desktop sync work runs from "Ops · 45 Claude: thread trees survive account switches"
(`local_190910a6-2e40-4373-bd6f-6d6e5cc0fed5`), and releases are prepared in "Ops · 19 Claude: super supervisor"
(`local_dd427091-8c9b-46d7-bbf5-d60add71f752`).
