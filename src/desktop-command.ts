import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { CliIO } from './cli.ts';
import type { Check } from './commands.ts';
import { ensureHome, loadConfig } from './config.ts';
import { appendLog } from './context.ts';
import { agentPlist, AGENT_LABEL, WATCH_LABEL, watchPlist, applySync, backupStore, desktopPaths, planSync, readOptions, writeOptions, type DesktopPaths, type Folder, type SyncPlan } from './desktop.ts';
import { installPaths } from './install.ts';
import { tryLock, type Lock } from './lock.ts';
import { runCreates, startWatcher } from './desktop-watch.ts';
import { applyPurge, planPurge } from './desktop-purge.ts';
import { runOrder, type OrderPlan } from './desktop-order.ts';

const USAGE = `Usage: baton desktop <command>

Keeps every Claude desktop Code-tab session visible in every Claude account signed in on this Mac.

Commands:
  status               Account folders, and what the next sync would do (default)
  sync [--dry-run]     Copy, update and hide session records across accounts now
  sync --creates-only [--dry-run]
                       Only copy records that are missing from some account (fast)
  watch                Run until stopped: copy a new session into every account within
                       about a second of it appearing (\`enable\` starts this for you)
  enable               Back up the session list, then sync every minute and watch for new
                       sessions in the background
  disable              Stop both background jobs (copies already made stay)
  flat [on|off]        Show every session at the top level of the sidebar, not nested under
                       the session it came from (Claude desktop 2.37 and later)
  order [--dry-run]    Give every account the same folder order in the sidebar (written
                       while Claude is closed; the watcher does it each time Claude quits)
  purge [--yes]        Remove the conversation files of sessions deleted in Claude (lists them
                       first; --yes removes them for good)
`;

function renderOrder(plan: OrderPlan): string {
  if (plan.skipped) return `not synced (${plan.skipped})`;
  if (!plan.order) return 'no account has a saved order yet (drag a folder in the sidebar)';
  const folders = `${plan.order.length} folders, from ${plan.source}`;
  if (!plan.changes.length) return `the same in all ${plan.accounts.length} accounts (${folders})`;
  return `${plan.changes.length} of ${plan.accounts.length} accounts differ; they get it the next time Claude is closed (${folders})`;
}

const short = (f: Folder) => `${f.account.slice(0, 8)}…/${f.org.slice(0, 8)}…`;

function renderPlan(plan: SyncPlan): string {
  const counts = { create: 0, update: 0, quarantine: 0, detach: 0, attach: 0 };
  for (const a of plan.actions) counts[a.kind]++;
  const relink = counts.detach ? `, un-nest ${counts.detach}` : counts.attach ? `, re-nest ${counts.attach}` : '';
  const lines = [`copy ${counts.create}, update ${counts.update}, hide ${counts.quarantine}${relink}; ${plan.skipped.length} skipped`];
  const label = { create: 'copy    ', update: 'update  ', quarantine: 'hide    ', detach: 'un-nest ', attach: 're-nest ' };
  for (const a of plan.actions) lines.push(`  ${label[a.kind]} → ${short(a.folder)}  ${a.title}`);
  for (const s of plan.skipped) lines.push(`  skip       ${s.title} (${s.reason})`);
  return lines.join('\n');
}

function renderLayout(plan: SyncPlan): string {
  const { layout } = plan;
  if (!layout.folders.length) return 'No Code-tab sessions found on this Mac.';
  return layout.folders
    .map((f) => `  ${short(f)}  ${f === layout.active ? '(loaded in Claude)' : ''}`.trimEnd())
    .join('\n');
}

const uid = () => process.getuid?.() ?? 501;

async function startAgent(paths: DesktopPaths, io: CliIO, launcher: string, home: string): Promise<boolean> {
  const load = async (file: string, label: string, text: string) => {
    // Unload a previous copy first; on a first enable there is none, and launchctl would print an error.
    if (existsSync(file)) await io.spawn('launchctl', ['bootout', `gui/${uid()}/${label}`], { cwd: io.cwd, env: io.env });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { mode: 0o644 });
    return (await io.spawn('launchctl', ['bootstrap', `gui/${uid()}`, file], { cwd: io.cwd, env: io.env })) === 0;
  };
  const sync = await load(paths.agent, AGENT_LABEL, agentPlist(launcher, home, join(home, 'logs', 'desktop-sync.err')));
  const watch = await load(paths.watchAgent, WATCH_LABEL, watchPlist(launcher, home, join(home, 'logs', 'desktop-watch.err')));
  return sync && watch;
}

export async function stopAgent(paths: DesktopPaths, io: CliIO): Promise<boolean> {
  let stopped = false;
  for (const [file, label] of [[paths.agent, AGENT_LABEL], [paths.watchAgent, WATCH_LABEL]] as const) {
    if (!existsSync(file)) continue;
    await io.spawn('launchctl', ['bootout', `gui/${uid()}/${label}`], { cwd: io.cwd, env: io.env });
    rmSync(file, { force: true });
    stopped = true;
  }
  return stopped;
}

/** Whether launchd has the watcher loaded and running (it lists a running state). */
function watcherRunning(): boolean {
  const out = spawnSync('launchctl', ['print', `gui/${uid()}/${WATCH_LABEL}`], { encoding: 'utf8' });
  return out.status === 0 && /\bstate = running\b/.test(out.stdout);
}

type Run = { busy: true } | { busy: false; plan: SyncPlan; result?: ReturnType<typeof applySync> };

const LOCK_WAIT_MS = 3 * 60_000;

/**
 * The background sync holds the lock while it runs, which can take a minute or more when the Mac is
 * short of memory. A command run by hand waits for it; the background job itself never waits.
 */
async function takeLock(home: string, io: CliIO, wait: boolean): Promise<Lock | null> {
  const path = join(home, 'locks', 'desktop-sync.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  let told = false;
  for (;;) {
    const lock = tryLock(path);
    if (lock || !wait || Date.now() >= deadline) return lock;
    if (!told) io.out('Waiting for the background sync to finish…\n');
    told = true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function sync(paths: DesktopPaths, home: string, now: Date, dryRun: boolean, lock: Lock | null): Run {
  if (!lock) return { busy: true };
  try {
    const plan = planSync(paths, now.getTime());
    if (dryRun || !plan.actions.length) return { busy: false, plan };
    const result = applySync(paths, plan, now);
    appendLog(home, 'desktop-sync', { ...result });
    return { busy: false, plan, result };
  } finally {
    lock.release();
  }
}

export function desktopChecks(env: NodeJS.ProcessEnv, home: string, claudeProjects: string): Check[] {
  const paths = desktopPaths(env, home, claudeProjects);
  if (!existsSync(paths.agent)) return [];
  const errors = join(home, 'logs', 'desktop-sync.err');
  const failing = existsSync(errors) && statSync(errors).size > 0;
  return [
    [true, `Claude desktop session sync: on (every minute${existsSync(paths.watchAgent) ? ', plus a watcher for new sessions' : ''})`],
    ...(failing ? [[false, `Claude desktop session sync reported errors: see ${errors} (delete it once fixed)`] as Check] : []),
  ];
}

export async function desktopCommand(args: string[], io: CliIO, now: () => Date = () => new Date()): Promise<number> {
  const [sub = 'status', ...rest] = args;
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    io.out(USAGE);
    return 0;
  }
  const { values } = parseArgs({ args: rest, options: { 'dry-run': { type: 'boolean' }, 'creates-only': { type: 'boolean' }, quiet: { type: 'boolean' }, yes: { type: 'boolean' } }, allowPositionals: sub === 'flat' });
  if (process.platform !== 'darwin') {
    io.err('baton desktop works with the Claude desktop app on macOS only.\n');
    return 1;
  }
  const config = loadConfig(io.env);
  ensureHome(config.home);
  const paths = desktopPaths(io.env, config.home, config.sources.claudeProjects);

  switch (sub) {
    case 'status': {
      const plan = planSync(paths, now().getTime());
      io.out(`Code-tab session folders (account/org):\n${renderLayout(plan)}\n\n`);
      io.out(`Background sync: ${existsSync(paths.agent) ? 'on, every minute' : 'off (`baton desktop enable` turns it on)'}\n`);
      io.out(`New-session watcher: ${existsSync(paths.watchAgent) ? (watcherRunning() ? 'on, running' : 'installed, but not running (see ~/.baton/logs/desktop-watch.err)') : 'off (`baton desktop enable` turns it on)'}\n`);
      io.out(`Flat sidebar: ${readOptions(paths).flat ? 'on' : 'off'}\n`);
      io.out(`Folder order: ${renderOrder(runOrder(paths, config.home, undefined, true).plan)}\n`);
      if (plan.layout.settling) io.out('Claude is switching accounts; nothing would run right now.\n');
      else if (plan.layout.folders.length < 2) io.out('Only one account has used the Code tab here, so there is nothing to sync yet.\n');
      else io.out(`Next sync would: ${renderPlan(plan)}\n`);
      return 0;
    }
    case 'sync': {
      if (values['creates-only']) {
        const started = Date.now();
        let run = runCreates(paths, config.home, now(), Boolean(values['dry-run']));
        for (let i = 0; run.busy && !values.quiet && i < 20; i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          run = runCreates(paths, config.home, now(), Boolean(values['dry-run']));
        }
        if (values.quiet) return 0;
        if (run.busy) {
          io.out('Another creates-only pass is running; try again in a moment.\n');
          return 0;
        }
        const ms = Date.now() - started;
        const { plan } = run;
        const detail = `${plan.scan.folders} folders, ${plan.scan.names} records listed, ${plan.scan.read} opened, ${ms} ms`;
        if (values['dry-run']) io.out(`Dry run, nothing written (${detail}). Would: ${renderPlan(plan)}\n`);
        else if (!run.result) io.out(`Nothing missing (${detail}).\n`);
        else io.out(`Copied ${run.result.created}${run.result.raced ? `; ${run.result.raced} left alone because Claude wrote them meanwhile` : ''} (${detail}).\n${renderPlan(plan)}\n`);
        return 0;
      }
      const lock = await takeLock(config.home, io, !values.quiet);
      const run = sync(paths, config.home, now(), Boolean(values['dry-run']), lock);
      if (run.busy) {
        if (!values.quiet) io.out('The background sync is still running after 3 minutes; try again later.\n');
        return 0;
      }
      // The folder order can only be written while Claude is closed; this pass is a fallback for the watcher.
      if (!values['dry-run']) runOrder(paths, config.home);
      if (values.quiet) return 0;
      if (run.plan.layout.settling) io.out('Claude is switching accounts; try again in a few seconds.\n');
      else if (values['dry-run']) io.out(`Dry run, nothing written. Would: ${renderPlan(run.plan)}\n`);
      else if (!run.result) {
        const skipped = run.plan.skipped.length ? `; ${run.plan.skipped.length} skipped for now, see \`baton desktop status\`` : '';
        io.out(`Nothing to do (${run.plan.sessions} sessions in ${run.plan.layout.folders.length} account folders${skipped}).\n`);
      }
      else {
        const r = run.result;
        const relink = r.detached ? `, un-nested ${r.detached}` : r.attached ? `, re-nested ${r.attached}` : '';
        io.out(`Copied ${r.created}, updated ${r.updated}, hid ${r.quarantined}${relink}${r.raced ? `; ${r.raced} left alone because Claude wrote them meanwhile` : ''}.\n${renderPlan(run.plan)}\n`);
      }
      return 0;
    }
    case 'order': {
      const run = runOrder(paths, config.home, undefined, Boolean(values['dry-run']));
      const r = run.result;
      if (values['dry-run'] || !r) io.out(`Dry run, nothing written. Folder order: ${renderOrder(run.plan)}\n`);
      else if (r.written) io.out(`Gave ${r.written} account${r.written === 1 ? '' : 's'} the folder order (${run.plan.order?.length} folders, from ${run.plan.source}).\n`);
      else if (r.raced) io.out('Claude saved its preferences meanwhile; nothing written. Try again.\n');
      else io.out(`Folder order: ${renderOrder(run.plan)}${r.skipped ? ` (${r.skipped})` : ''}\n`);
      return 0;
    }
    case 'watch': {
      const watcher = startWatcher({
        paths,
        home: config.home,
        now,
        onError: (error) => io.err(`${new Date().toISOString()} desktop-watch: ${error instanceof Error ? error.message : String(error)}\n`),
      });
      await new Promise<void>((resolve) => {
        for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, resolve);
      });
      watcher.stop();
      return 0;
    }
    case 'enable': {
      if (!existsSync(paths.store)) {
        io.err('Claude desktop has not stored any Code-tab sessions on this Mac yet.\n');
        return 1;
      }
      const launcher = installPaths(io.env, config.home).launcher;
      if (!existsSync(launcher)) {
        io.err('The batonpass launcher is missing: run `baton install` first.\n');
        return 1;
      }
      const backup = backupStore(paths, now());
      io.out(`Backed up the session list to ${backup}\n`);
      const run = sync(paths, config.home, now(), false, await takeLock(config.home, io, true));
      if (!run.busy && run.result) io.out(`First sync: copied ${run.result.created}, updated ${run.result.updated}, hid ${run.result.quarantined}.\n`);
      if (!(await startAgent(paths, io, launcher, config.home))) {
        io.err(`launchctl could not load ${paths.agent}.\n`);
        return 1;
      }
      io.out(
        'Background sync is on: every minute, sessions are copied into the other accounts\' folders, and a watcher copies each new session within about a second.\n' +
          'Claude shows them the next time you switch account. `baton desktop status` shows what it does; `baton desktop disable` stops it.\n',
      );
      return 0;
    }
    case 'disable': {
      const stopped = await stopAgent(paths, io);
      io.out(stopped ? 'Background sync and watcher are off. Copies already made stay, and so does the backup in ~/.baton/desktop-sync.\n' : 'Background sync was not on.\n');
      return 0;
    }
    case 'flat': {
      const [state] = rest.filter((a) => !a.startsWith('-'));
      if (state === undefined) {
        io.out(`Flat sidebar: ${readOptions(paths).flat ? 'on' : 'off'}\n`);
        return 0;
      }
      if (state !== 'on' && state !== 'off') {
        io.err('Usage: baton desktop flat [on|off]\n');
        return 2;
      }
      writeOptions(paths, { flatSidebar: state === 'on' });
      const run = sync(paths, config.home, now(), false, await takeLock(config.home, io, true));
      const done = !run.busy && run.result ? (state === 'on' ? run.result.detached : run.result.attached) : 0;
      io.out(
        state === 'on'
          ? `Flat sidebar is on: sessions are shown at the top level instead of under the session they came from (${done} un-nested now).\n`
          : `Flat sidebar is off: sessions batonpass un-nested go back under the session they came from (${done} re-nested now).\n`,
      );
      io.out(
        'The account open in Claude changes after you switch account, or after you quit Claude (⌘Q), wait a minute and reopen it.\n' +
          (existsSync(paths.agent) ? '' : 'The background sync is off, so only this run applied it: `baton desktop enable` keeps it applied.\n'),
      );
      return 0;
    }
    case 'purge': {
      const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
      const lock = await takeLock(config.home, io, true);
      if (!lock) {
        io.out('The background sync is still running after 3 minutes; try again later.\n');
        return 0;
      }
      try {
        const plan = planPurge(paths, now().getTime());
        for (const s of plan.skipped) io.out(`  wait  ${s.title} (${s.reason})\n`);
        if (!plan.items.length) {
          io.out('No deleted session has conversation files left to remove.\n');
          return 0;
        }
        if (!values.yes) {
          io.out(`These ${plan.items.length} sessions were deleted in Claude and no account lists them any more; their conversation files take ${mb(plan.bytes)}:\n`);
          for (const item of plan.items) io.out(`  ${item.title} (${mb(item.bytes)})\n`);
          io.out('Nothing was removed. `baton desktop purge --yes` removes them for good: they can no longer be resumed or searched.\n');
          return 0;
        }
        const done = applyPurge(paths, plan);
        appendLog(config.home, 'desktop-purge', { removed: done.removed, bytes: done.bytes });
        io.out(`Removed the conversation files of ${done.removed} deleted sessions (${mb(done.bytes)}).\n`);
        return 0;
      } finally {
        lock.release();
      }
    }
    default:
      io.err(`Unknown desktop command: ${sub}\n\n${USAGE}`);
      return 2;
  }
}
