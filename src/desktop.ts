import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Keeps Claude desktop's Code-tab session list the same in every account on this Mac.
 *
 * The app files its sidebar under `claude-code-sessions/<accountUuid>/<orgUuid>/<sessionId>.json`
 * and reads only the signed-in pair, while the transcripts those records point to are shared in
 * ~/.claude/projects. The app reads a folder only when it starts or switches account, so copies
 * written into the other folders appear at the next switch. Copies drop the fields that belong to
 * the source account (connectors, Remote Control, scheduled tasks, cloud links).
 */

export interface DesktopPaths {
  store: string;
  /** Claude's main log, oldest file first. */
  logs: string[];
  projects: string;
  agent: string;
  /** The long-running watcher that creates new records in every account at once. */
  watchAgent: string;
  work: string;
  /**
   * `{ "flatSidebar": true }` while sessions are shown flat (`baton desktop flat on`); `"sshSessions": true` also copies
   * sessions Claude runs on a host over SSH.
   */
  options: string;
  /** Sessions batonpass detached from their parent, so `flat off` can attach them again. */
  detached: string;
  /** Claude Code's `<pid>.json` files for running sessions. */
  liveSessions: string;
  /** How far each log file was read, so a sync reads only the lines Claude added since. */
  logMarks: string;
}

export interface Folder {
  account: string;
  org: string;
  path: string;
}

export interface Layout {
  folders: Folder[];
  /** The folder Claude loaded last; never modified, only added to. */
  active: Folder | null;
  /** Claude switched account a moment ago: wait for it to settle. */
  settling: boolean;
  /** With Claude quit, no folder is held in memory and every one can be changed. */
  running: boolean;
}

export type Action =
  | { kind: 'create' | 'update' | 'detach' | 'attach'; folder: Folder; sessionId: string; title: string; record: Record<string, unknown>; mtimeMs: number; expectMtimeMs?: number; detaches?: boolean }
  | { kind: 'quarantine'; folder: Folder; sessionId: string; title: string; file: string; expectMtimeMs: number; tombstones: string[]; stamp: number };

export interface Skip {
  sessionId: string;
  title: string;
  reason: string;
}

export interface SyncPlan {
  layout: Layout;
  sessions: number;
  actions: Action[];
  skipped: Skip[];
  /** Sessions batonpass no longer needs to remember as detached (flat sidebar turned off and undone). */
  reattached: string[];
}

export interface SyncResult {
  created: number;
  updated: number;
  quarantined: number;
  detached: number;
  attached: number;
  raced: number;
}

export interface SyncOptions {
  /** Show every session at the top level instead of nested under the session it came from. */
  flat: boolean;
  /** Sessions batonpass detached earlier. */
  detached: Set<string>;
  running: boolean;
  /** Also copy SSH sessions (opt-in: each account then starts its own process for them on the host). */
  ssh?: boolean;
}

export const AGENT_LABEL = 'batonpass.desktop-sync';
export const WATCH_LABEL = 'batonpass.desktop-watch';
const SYNC_INTERVAL_SECONDS = 60;
/** An initialisation replaced within this time was a transient state during a switch. */
const SETTLE_MS = 10_000;
/** A transcript written this recently belongs to a running turn: copy it once it is idle. */
const BUSY_MS = 60_000;
/** A record Claude saved this recently may belong to a session still running in that account. */
const RECENT_SAVE_MS = 10 * 60_000;
const MAX_RECORD_BYTES = 10 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INIT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\b.*\[LocalSessionManager\] Initialization succeeded — accountId=([0-9a-f-]{36}), orgId=([0-9a-f-]{36})/;

/** Fields owned by the account or org that created the session, or runtime state of its process. */
const ACCOUNT_FIELDS = new Set([
  'bridgeSessionIds', 'remoteMcpServersConfig', 'enabledMcpTools', 'withheldConnectorHosts',
  'scheduledTaskId', 'scheduledRunContinued', 'spaceId', 'movedToCloud', 'envScopeId',
  'startedFromEnvironmentId', 'cloudSpawnedTasks', 'publishedArtifacts', 'emailAddress',
  'isRunning', 'armedWorkAtQuit', 'interruptedByQuitAt', 'interruptedUnseenResume', 'pendingFirstStart',
  'interruptedAwaitingPerson', 'lastTurnCutShort', 'pendingSystemReminder',
  // When present, deleting the session also deletes its transcript.
  'importedFrom',
  // SSH sessions: the process this account started on the host. Another account starts its own process there from
  // the same transcript instead of attaching to one that runs under another login.
  'sshRemoteProcessId', 'sshReattach',
]);
/** Fields added by a later Claude version that look account-bound are dropped too. */
const ACCOUNT_LIKE = /account|organi[sz]ation|orgid|bridge|cloud|remote|mcp|connector|email|scheduled/i;

export function desktopPaths(env: NodeJS.ProcessEnv, batonHome: string, claudeProjects: string): DesktopPaths {
  const home = env.HOME ?? homedir();
  const logDir = join(home, 'Library', 'Logs', 'Claude');
  return {
    store: join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions'),
    logs: [join(logDir, 'main1.log'), join(logDir, 'main.log')],
    projects: claudeProjects,
    agent: join(home, 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`),
    watchAgent: join(home, 'Library', 'LaunchAgents', `${WATCH_LABEL}.plist`),
    work: join(batonHome, 'desktop-sync'),
    options: join(batonHome, 'desktop-sync', 'options.json'),
    detached: join(batonHome, 'desktop-sync', 'detached.json'),
    liveSessions: join(home, '.claude', 'sessions'),
    logMarks: join(batonHome, 'desktop-sync', 'log-marks.json'),
  };
}

/** Not account-bound despite its name: where an SSH session's transcript lives on the host. */
const PORTABLE = new Set(['sshRemoteTranscriptPath']);
const isAccountField = (key: string) => !PORTABLE.has(key) && (ACCOUNT_FIELDS.has(key) || ACCOUNT_LIKE.test(key));

/** A session Claude runs on a host over SSH: its transcript and folder are on that host, not on this Mac. */
const isServerThread = (record: Record<string, unknown>) =>
  typeof (record.sshConfig as { sshHost?: unknown } | undefined)?.sshHost === 'string' && !record.wslConfig && !record.movedToCloud;

/**
 * A run a scheduled task started that has not finished a turn, or ended on an error (a usage limit, often).
 * Claude lists it under Scheduled in the account whose task it is. Copied without that link (account-bound),
 * it would show as an ordinary thread in every other account: a task that keeps failing left one empty row
 * there per run. It is copied once it finishes a turn, or once someone carries it on
 * (`scheduledRunContinued`): from then on it is a session like any other.
 */
const isUnfinishedRun = (record: Record<string, unknown>) =>
  typeof record.scheduledTaskId === 'string' && record.scheduledTaskId !== '' && record.scheduledRunContinued !== true
  && (Boolean(record.error) || !(typeof record.completedTurns === 'number' && record.completedTurns > 0));

/** Why such a run is not created in the accounts that lack it. */
const UNFINISHED_RUN = 'scheduled run failed or not finished';

/** The record as another account should see it. */
export function portable(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !isAccountField(key)));
}

function realDirs(path: string): string[] {
  try {
    return readdirSync(path).filter((name) => UUID.test(name) && isRealDir(join(path, name)));
  } catch {
    return [];
  }
}

function isRealDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

interface Init {
  at: number;
  account: string;
  org: string;
}

const NEEDLE = Buffer.from('Initialization succeeded');
/** Bytes before a mark that must be unchanged for the mark to apply: guards against a log rewritten in place. */
const MARK_TAIL = 256;

/** Where a log file was read up to (just after a newline) and the loads found before that point. */
interface LogMark {
  ino: number;
  offset: number;
  tail: string;
  inits: Init[];
}

function readRange(path: string, from: number, to: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(Math.max(0, to - from));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (!n) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

function scanInits(buf: Buffer, into: Init[]): void {
  for (let start = buf.indexOf(NEEDLE); start !== -1; start = buf.indexOf(NEEDLE, start + 1)) {
    const from = buf.lastIndexOf(0x0a, start) + 1;
    const to = buf.indexOf(0x0a, start);
    const match = INIT.exec(buf.toString('utf8', from, to === -1 ? buf.length : to));
    if (match) into.push({ at: new Date(`${match[1]}T${match[2]}`).getTime(), account: match[3]!, org: match[4]! });
  }
}

function readMarks(file: string): LogMark[] {
  try {
    const marks = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(marks) ? (marks as LogMark[]) : [];
  } catch {
    return [];
  }
}

function writeMarks(file: string, marks: LogMark[]): void {
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(marks));
    renameSync(tmp, file);
  } catch {
    // Only an optimisation: the next run reads the logs in full.
  }
}

/**
 * Claude's sidebar loads, from its main log. With `marksFile`, each file is read only from where
 * the previous run stopped; marks follow a file by inode, so they survive Claude's log rotation.
 */
export function readInits(logs: string[], marksFile?: string): Init[] {
  const known = marksFile ? readMarks(marksFile) : [];
  const marks: LogMark[] = [];
  const inits: Init[] = [];
  for (const path of logs) {
    let size: number;
    let ino: number;
    try {
      ({ size, ino } = statSync(path));
    } catch {
      continue;
    }
    const mark = known.find((m) => m.ino === ino && m.offset <= size);
    const tail = mark ? readRange(path, Math.max(0, mark.offset - MARK_TAIL), mark.offset)?.toString('latin1') : undefined;
    const start = mark && tail === mark.tail ? mark.offset : 0;
    const found = start ? [...mark!.inits] : [];
    const buf = readRange(path, start, size);
    if (!buf) continue;
    // Complete lines are remembered; a line still being written is read again next time.
    const end = buf.lastIndexOf(0x0a) + 1;
    scanInits(buf.subarray(0, end), found);
    const offset = start + end;
    marks.push({ ino, offset, tail: readRange(path, Math.max(0, offset - MARK_TAIL), offset)?.toString('latin1') ?? '', inits: found });
    inits.push(...found);
    scanInits(buf.subarray(end), inits);
  }
  if (marksFile) writeMarks(marksFile, marks);
  return inits.sort((a, b) => a.at - b.at);
}

const recordFiles = (folder: Folder) => {
  try {
    return readdirSync(folder.path).filter((name) => name.startsWith('local_') && name.endsWith('.json'));
  } catch {
    return [];
  }
};

/**
 * Which account folders are real: those holding sessions, or that Claude loaded and kept for more
 * than a moment. A switch can briefly pair the new org with the old account; that folder is skipped.
 */
export function discover(paths: DesktopPaths, now: number, running = true): Layout {
  const inits = readInits(paths.logs, paths.logMarks);
  const settled = new Set<string>();
  inits.forEach((init, i) => {
    const next = inits[i + 1];
    if ((next ? next.at : now) - init.at >= SETTLE_MS) settled.add(`${init.account}/${init.org}`);
  });
  const folders: Folder[] = [];
  for (const account of realDirs(paths.store)) {
    for (const org of realDirs(join(paths.store, account))) {
      const folder = { account, org, path: join(paths.store, account, org) };
      if (recordFiles(folder).length || settled.has(`${account}/${org}`)) folders.push(folder);
    }
  }
  const last = inits.at(-1);
  const active = last ? (folders.find((f) => f.account === last.account && f.org === last.org) ?? null) : null;
  return { folders, active, settling: Boolean(last && now - last.at < SETTLE_MS), running };
}

/** Every real account/org folder, whether or not Claude has loaded it. */
export function allFolders(paths: DesktopPaths): Folder[] {
  return realDirs(paths.store).flatMap((account) =>
    realDirs(join(paths.store, account)).map((org) => ({ account, org, path: join(paths.store, account, org) })),
  );
}

export interface Copy {
  folder: Folder;
  file: string;
  mtimeMs: number;
  record: Record<string, unknown>;
}

export function readCopy(folder: Folder, name: string): Copy | null {
  const file = join(folder.path, name);
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_RECORD_BYTES) return null;
    const record = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (typeof record !== 'object' || record === null || Array.isArray(record)) return null;
    const id = (record as Record<string, unknown>).sessionId;
    if (typeof id !== 'string' || `${id}.json` !== name) return null;
    return { folder, file, mtimeMs: st.mtimeMs, record: record as Record<string, unknown> };
  } catch {
    // Claude skips records it cannot read; so do we.
    return null;
  }
}

export function readCopies(folder: Folder): Copy[] {
  return recordFiles(folder).flatMap((name) => readCopy(folder, name) ?? []);
}

/**
 * A folder's tombstones, read on demand: the directory is listed once and a `deleted_<id>` file is
 * opened only when that id is asked about.
 */
export interface Graves {
  has(id: string): boolean;
  get(id: string): number | undefined;
}

export function lazyGraves(folderPath: string, names: string[]): Graves {
  const present = new Set(names.filter((n) => n.startsWith('deleted_')).map((n) => n.slice('deleted_'.length)));
  const cache = new Map<string, number>();
  return {
    has: (id) => present.has(id),
    get(id) {
      if (!present.has(id)) return undefined;
      let stamp = cache.get(id);
      if (stamp === undefined) {
        const file = join(folderPath, `deleted_${id}`);
        try {
          const value = Number(readFileSync(file, 'utf8').trim());
          stamp = Number.isFinite(value) && value > 0 ? value : statSync(file).mtimeMs;
        } catch {
          return undefined;
        }
        cache.set(id, stamp);
      }
      return stamp;
    },
  };
}

/** Claude names a deleted session's tombstones after its record stem and its transcript ids. */
export function tombstoneIds(sessionId: string, copies: Copy[]): string[] {
  const stem = sessionId.replace(/^local_/, '');
  return [...new Set([stem, ...copies.flatMap((c) => [String(c.record.cliSessionId ?? ''), ...strings(c.record.priorCliSessionIds)])].filter(Boolean))];
}

/** When the session was deleted in any account, 0 if never. A copy saved after that time revives it. */
export function deletedAtOf(ids: string[], folders: Folder[], graves: Map<string, Graves>): number {
  return Math.max(0, ...folders.flatMap((f) => ids.map((id) => graves.get(f.path)?.get(id) ?? 0)));
}

/** `deleted_<id>` holds the deletion time in milliseconds. */
export function tombstones(folder: Folder): Map<string, number> {
  const out = new Map<string, number>();
  try {
    for (const name of readdirSync(folder.path)) {
      if (!name.startsWith('deleted_')) continue;
      const file = join(folder.path, name);
      const stamp = Number(readFileSync(file, 'utf8').trim());
      out.set(name.slice('deleted_'.length), Number.isFinite(stamp) && stamp > 0 ? stamp : statSync(file).mtimeMs);
    }
  } catch {
    // Missing folder: no tombstones.
  }
  return out;
}

function transcripts(projects: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const dir of (() => { try { return readdirSync(projects); } catch { return []; } })()) {
    try {
      for (const name of readdirSync(join(projects, dir))) {
        if (name.endsWith('.jsonl')) out.set(name.slice(0, -'.jsonl'.length), statSync(join(projects, dir, name)).mtimeMs);
      }
    } catch {
      // Not a directory.
    }
  }
  return out;
}

export const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
/**
 * The folder Claude has loaded is only added to. When the log does not say which one it is, none is
 * changed. With Claude quit, nothing is loaded.
 */
const loaded = (layout: Layout, f: Folder) =>
  layout.running && (layout.active ? layout.active.account === f.account && layout.active.org === f.org : true);

/** The session this one was started from or forked from, which Claude desktop 2.37+ nests it under. */
function parentOf(record: Record<string, unknown>): string | null {
  const spawned = record.spawnedFrom as { sessionId?: unknown } | undefined;
  const parent = typeof spawned?.sessionId === 'string' ? spawned.sessionId : record.forkedFromSessionId;
  return typeof parent === 'string' && parent !== record.sessionId ? parent : null;
}

/**
 * Claude says why it cut a session loose itself: `lineageDetachedBy` ("user" or "agent": someone moved
 * it to the top level) or `spawnedFrom.deletedParent` (its parent was deleted). batonpass never undoes those.
 */
function claudeDetached(record: Record<string, unknown>): boolean {
  const spawned = record.spawnedFrom as { deletedParent?: unknown } | undefined;
  return record.lineageDetachedBy !== undefined || (spawned?.deletedParent !== undefined && spawned.deletedParent !== null);
}

/**
 * `lineageDetached` is Claude's own flag for a session cut loose from its parent: the session then
 * shows at the top level. Flat mode sets it on every child; turning flat mode off removes it again
 * from the sessions batonpass detached, unless Claude has since detached the session itself.
 */
function shaped(record: Record<string, unknown>, options: SyncOptions): Record<string, unknown> {
  if (options.flat) return parentOf(record) && record.lineageDetached !== true ? { ...record, lineageDetached: true } : record;
  if (record.lineageDetached === true && options.detached.has(String(record.sessionId)) && !claudeDetached(record)) {
    const { lineageDetached: _, ...rest } = record;
    return rest;
  }
  return record;
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function ineligible(record: Record<string, unknown>, known: (cli: string) => number | undefined, ssh: boolean): string | null {
  const cli = record.cliSessionId;
  if (typeof cli !== 'string' || !cli) return 'no transcript id';
  if (ssh && isServerThread(record)) {
    const path = record.sshRemoteTranscriptPath;
    return typeof path === 'string' && path.endsWith(`/${cli}.jsonl`) ? null : 'host transcript path missing';
  }
  if (known(cli) === undefined) return 'transcript missing';
  if (record.sshConfig || record.wslConfig || record.movedToCloud) return 'not a local session';
  return null;
}

/**
 * Whether and how a session is copied to an account that lacks it. Both the full pass and the
 * creates-only pass decide through this, so they can never disagree.
 */
function shareable(newest: Copy, known: (cli: string) => number | undefined, options: SyncOptions) {
  const reason = ineligible(newest.record, known, options.ssh === true);
  const worktree = newest.record.worktreePath;
  // An SSH session's worktree is on its host: Claude reports it there if it is gone.
  const worktreeGone = !isServerThread(newest.record) && typeof worktree === 'string' && worktree !== '' && !existsSync(worktree);
  const base = portable(newest.record);
  const shared = shaped(base, options);
  // Only flags batonpass sets are remembered: Claude detaches a session itself when its parent is deleted.
  return { reason, worktreeGone, unfinishedRun: isUnfinishedRun(newest.record), shared, sharedDetaches: options.flat && shared !== base };
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
};

const readDetached = (paths: DesktopPaths) => new Set(strings((readJson(paths.detached) as { sessions?: unknown } | null)?.sessions));

export function readOptions(paths: DesktopPaths): SyncOptions {
  const options = readJson(paths.options) as { flatSidebar?: unknown; sshSessions?: unknown } | null;
  return { flat: options?.flatSidebar === true, ssh: options?.sshSessions === true, detached: readDetached(paths), running: claudeRunning() };
}

export function claudeRunning(): boolean {
  const ps = spawnSync('ps', ['-axo', 'comm'], { encoding: 'utf8' });
  // If ps fails, assume Claude runs: that only makes the sync more careful.
  return ps.status !== 0 || ps.stdout.split('\n').some((line) => line.trim().endsWith('/Claude.app/Contents/MacOS/Claude'));
}

export function planSync(paths: DesktopPaths, now: number, options: SyncOptions = readOptions(paths)): SyncPlan {
  const layout = discover(paths, now, options.running);
  const plan: SyncPlan = { layout, sessions: 0, actions: [], skipped: [], reattached: [] };
  if (layout.settling) return plan;
  const transcriptTimes = transcripts(paths.projects);
  const known = (cli: string) => transcriptTimes.get(cli);
  const graves = new Map<string, Graves>();
  // Names first, then one session's copies at a time: tens of thousands of records do not fit in memory together.
  const groups = new Map<string, Array<{ folder: Folder; name: string }>>();
  for (const folder of layout.folders) {
    const names = listNames(folder);
    graves.set(folder.path, lazyGraves(folder.path, names));
    for (const name of names) {
      if (!name.startsWith('local_') || !name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      const files = groups.get(id);
      if (files) files.push({ folder, name });
      else groups.set(id, [{ folder, name }]);
    }
  }
  for (const [sessionId, files] of groups) {
    const copies = files.flatMap(({ folder, name }) => readCopy(folder, name) ?? []);
    if (!copies.length) continue;
    plan.sessions++;
    const newest = copies.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
    const title = typeof newest.record.title === 'string' ? newest.record.title : sessionId;
    const ids = tombstoneIds(sessionId, copies);
    const deletedAt = deletedAtOf(ids, layout.folders, graves);

    if (deletedAt >= newest.mtimeMs) {
      // Deleted in one account: hide it everywhere, keeping each copy in quarantine.
      for (const copy of copies) {
        if (loaded(layout, copy.folder)) continue;
        if (now - copy.mtimeMs < RECENT_SAVE_MS) {
          plan.skipped.push({ sessionId, title, reason: 'deleted elsewhere, but saved here recently' });
          continue;
        }
        const missing = ids.filter((id) => !graves.get(copy.folder.path)?.has(id));
        plan.actions.push({ kind: 'quarantine', folder: copy.folder, sessionId, title, file: copy.file, expectMtimeMs: copy.mtimeMs, tombstones: missing, stamp: deletedAt });
      }
      continue;
    }

    const cli = typeof newest.record.cliSessionId === 'string' ? known(newest.record.cliSessionId) : undefined;
    const busy = cli !== undefined && now - cli < BUSY_MS;
    const planned = new Set<string>();
    const { reason, worktreeGone, unfinishedRun, shared, sharedDetaches } = shareable(newest, known, options);
    if (reason) plan.skipped.push({ sessionId, title, reason });
    for (const folder of reason ? [] : layout.folders) {
      if (folder.path === newest.folder.path) continue;
      const existing = copies.find((c) => c.folder.path === folder.path);
      if (!existing) {
        // A busy session is still copied: a missing record cannot clash with a Claude save, and Claude
        // reads a folder only at start or sign-in, so waiting for idle would leave a new thread invisible.
        // A copy that already exists (made by an earlier version) is still kept up to date below, so archiving the run hides it too.
        if (worktreeGone || unfinishedRun) continue;
        plan.actions.push({ kind: 'create', folder, sessionId, title, record: shared, mtimeMs: newest.mtimeMs, detaches: sharedDetaches });
        continue;
      }
      if (existing.mtimeMs >= newest.mtimeMs || loaded(layout, folder)) continue;
      if (now - existing.mtimeMs < RECENT_SAVE_MS) continue;
      const own = Object.fromEntries(Object.entries(existing.record).filter(([key]) => isAccountField(key)));
      const merged = shaped({ ...shared, ...own }, options);
      if (sameJson(merged, existing.record)) continue;
      planned.add(folder.path);
      const detaches = sharedDetaches || (options.flat && merged.lineageDetached === true && existing.record.lineageDetached !== true);
      plan.actions.push({ kind: 'update', folder, sessionId, title, record: merged, mtimeMs: newest.mtimeMs, expectMtimeMs: existing.mtimeMs, detaches });
    }
    if (!reason && worktreeGone) plan.skipped.push({ sessionId, title, reason: 'worktree no longer exists' });
    else if (!reason && unfinishedRun && copies.length < layout.folders.length) plan.skipped.push({ sessionId, title, reason: UNFINISHED_RUN });

    // Flat sidebar: detach (or, after `flat off`, re-attach) each copy in place, keeping its time. This
    // one flag is also set in the folder Claude has loaded: Claude reads the folder only when it starts
    // or switches account, so the change shows at the next restart, and an idle record is not saved
    // again from memory. If Claude does save it, its version wins and a later run sets the flag again.
    for (const copy of copies) {
      const want = shaped(copy.record, options);
      if (want === copy.record) continue;
      if (planned.has(copy.folder.path) || busy || now - copy.mtimeMs < RECENT_SAVE_MS) continue;
      const kind = options.flat ? 'detach' : 'attach';
      plan.actions.push({ kind, folder: copy.folder, sessionId, title, record: want, mtimeMs: copy.mtimeMs, expectMtimeMs: copy.mtimeMs });
    }
    // After `flat off`, Claude still holds the flat flag in memory for the account it has open, and writes
    // it back each time it saves that session (every turn), until its next restart or account switch.
    // So batonpass keeps the sessions it detached on its list and re-attaches every such write-back; it
    // lets a session go only once Claude has detached it itself.
    if (!options.flat && options.detached.has(sessionId) && claudeDetached(newest.record)) plan.reattached.push(sessionId);
  }
  return plan;
}

/** Every file name in a folder; one directory listing is all a creates-only pass reads of a folder that is complete. */
function listNames(folder: Folder): string[] {
  try {
    return readdirSync(folder.path);
  } catch {
    return [];
  }
}

/** Options for a creates-only pass: no `ps` call, since creating never depends on whether Claude runs. */
export function readCreateOptions(paths: DesktopPaths): SyncOptions {
  const options = readJson(paths.options) as { flatSidebar?: unknown; sshSessions?: unknown } | null;
  return { flat: options?.flatSidebar === true, ssh: options?.sshSessions === true, detached: readDetached(paths), running: true };
}

/** Looks a transcript up by id in ~/.claude/projects: the folders are listed once, and only a transcript asked about is stat-ed. */
function transcriptLookup(projects: string): (cli: string) => number | undefined {
  let files: Map<string, string> | undefined;
  const list = () => {
    const out = new Map<string, string>();
    for (const dir of (() => { try { return readdirSync(projects); } catch { return []; } })()) {
      try {
        for (const name of readdirSync(join(projects, dir))) {
          const cli = name.slice(0, -'.jsonl'.length);
          if (name.endsWith('.jsonl') && !out.has(cli)) out.set(cli, join(projects, dir, name));
        }
      } catch {
        // Not a directory.
      }
    }
    return out;
  };
  return (cli) => {
    files ??= list();
    const file = files.get(cli);
    return file === undefined ? undefined : statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  };
}

/** The fields that decide whether a session can be copied (`shareable`, tombstones, the skip list). */
const JUDGED_FIELDS = ['sessionId', 'cliSessionId', 'priorCliSessionIds', 'title', 'createdAt', 'worktreePath', 'sshConfig', 'sshRemoteTranscriptPath', 'wslConfig', 'movedToCloud', 'scheduledTaskId', 'scheduledRunContinued', 'completedTurns', 'error'];

/**
 * What the watcher remembers between passes of the records it opened, by file: enough to judge the
 * session again without opening the file while it is unchanged. Never enough to copy it.
 */
export type JudgedRecords = Map<string, { ino: number; size: number; mtimeMs: number; record: Record<string, unknown> }>;

export interface CreateScan {
  /** Folders listed. */
  folders: number;
  /** Record files seen across all folders (names only). */
  names: number;
  /** Records opened: the newest copy of each session missing from some folder, and all its copies if it is created. */
  read: number;
  /** New sessions (created under a minute ago) skipped only because their transcript is not written yet. */
  waiting: number;
  /** Every record file listed, as `account/org/name` relative to the store: the watcher ignores saves of these. */
  listed: Set<string>;
}

/** How long a fresh session may wait for Claude to write its transcript before it is treated as ineligible. */
export const FRESH_SESSION_MS = 60_000;
const TRANSCRIPT_PENDING = new Set(['no transcript id', 'transcript missing', 'host transcript path missing']);

/**
 * The fast path: only copies that are missing. Each folder is listed (names only); a session missing
 * from some folder has its newest record read and is judged by the same rules as the full pass
 * (`shareable`, tombstones through `deletedAtOf`); its other copies are read only if it is created.
 * Old sessions whose transcript is gone stay missing for good, so with `judged` (the watcher's memory)
 * an unchanged record is not opened again at every pass. Sessions present everywhere are never opened, and
 * nothing is updated, detached, attached or quarantined here: the full pass keeps those.
 *
 * It does not wait for Claude to settle after a sign-in: a record missing from a folder cannot clash
 * with Claude's in-memory copy of that folder, and the sooner it exists the sooner the app loads it.
 */
export function planCreates(paths: DesktopPaths, now: number, options: SyncOptions = readCreateOptions(paths), judged?: JudgedRecords): SyncPlan & { scan: CreateScan } {
  const layout = discover(paths, now, options.running);
  const plan: SyncPlan & { scan: CreateScan } = { layout, sessions: 0, actions: [], skipped: [], reattached: [], scan: { folders: layout.folders.length, names: 0, read: 0, waiting: 0, listed: new Set() } };
  if (layout.folders.length < 2) return plan;
  const listings = layout.folders.map((folder) => {
    const names = listNames(folder);
    const files = new Map(names.filter((n) => n.startsWith('local_') && n.endsWith('.json')).map((n) => [n.slice(0, -'.json'.length), n]));
    plan.scan.names += files.size;
    for (const name of files.values()) plan.scan.listed.add(`${folder.account}/${folder.org}/${name}`);
    return { folder, files, graves: lazyGraves(folder.path, names) };
  });
  const graves = new Map(listings.map((l) => [l.folder.path, l.graves]));
  const everywhere = new Set<string>();
  for (const l of listings) for (const id of l.files.keys()) everywhere.add(id);
  const known = transcriptLookup(paths.projects);
  const kept: JudgedRecords = new Map();
  const deleted = (sessionId: string, newest: Copy, copies: Copy[]) =>
    deletedAtOf(tombstoneIds(sessionId, copies), layout.folders, graves) >= newest.mtimeMs;
  for (const sessionId of everywhere) {
    if (listings.every((l) => l.files.has(sessionId))) continue;
    const files = listings
      .flatMap((l) => {
        const name = l.files.get(sessionId);
        const file = name && join(l.folder.path, name);
        const st = file && lstatSync(file, { throwIfNoEntry: false });
        return st ? [{ folder: l.folder, name: name!, file: file!, st }] : [];
      })
      .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    let newest: Copy | null = null;
    let whole = false;
    for (const { folder, name, file, st } of files) {
      const was = judged?.get(file);
      if (was && was.ino === st.ino && was.size === st.size && was.mtimeMs === st.mtimeMs) {
        newest = { folder, file, mtimeMs: st.mtimeMs, record: was.record };
        kept.set(file, was);
      } else if ((newest = readCopy(folder, name))) {
        whole = true;
        plan.scan.read++;
        const record = Object.fromEntries(Object.entries(newest.record).filter(([key]) => JUDGED_FIELDS.includes(key)));
        kept.set(file, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, record });
      }
      if (newest) break;
    }
    if (!newest) continue;
    plan.sessions++;
    const title = typeof newest.record.title === 'string' ? newest.record.title : sessionId;
    // Deleted in some account (and not saved since): never create it; the full pass hides the copies.
    if (deleted(sessionId, newest, [newest])) continue;
    const { reason, worktreeGone, unfinishedRun } = shareable(newest, known, options);
    if (reason) {
      plan.skipped.push({ sessionId, title, reason });
      // Claude writes the record first and the transcript a moment later: the watcher looks again soon.
      // Fresh means created, not saved, recently: Claude re-saves an old record without a transcript all the time.
      const created = typeof newest.record.createdAt === 'number' ? newest.record.createdAt : newest.mtimeMs;
      if (TRANSCRIPT_PENDING.has(reason) && now - created < FRESH_SESSION_MS) plan.scan.waiting++;
      continue;
    }
    if (worktreeGone) {
      plan.skipped.push({ sessionId, title, reason: 'worktree no longer exists' });
      continue;
    }
    if (unfinishedRun) {
      plan.skipped.push({ sessionId, title, reason: UNFINISHED_RUN });
      continue;
    }
    // It will be created: read every copy whole. An older one can name a transcript id that was deleted.
    const copies = files.flatMap(({ folder, name, file }) => {
      if (whole && file === newest.file) return [newest];
      const copy = readCopy(folder, name);
      if (copy) plan.scan.read++;
      return copy ?? [];
    });
    if (!copies.length) continue;
    const source = copies.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
    if (deleted(sessionId, source, copies)) continue;
    const verdict = shareable(source, known, options);
    if (verdict.reason || verdict.worktreeGone || verdict.unfinishedRun) continue; // Saved while this pass ran: the next one judges it.
    for (const l of listings) {
      if (l.files.has(sessionId)) continue;
      plan.actions.push({ kind: 'create', folder: l.folder, sessionId, title, record: verdict.shared, mtimeMs: source.mtimeMs, detaches: verdict.sharedDetaches });
    }
  }
  if (judged) {
    judged.clear();
    for (const [file, was] of kept) judged.set(file, was);
  }
  return plan;
}

function assertRealDir(path: string): void {
  if (!isRealDir(path)) throw new Error(`${path} is not a plain directory`);
}

/** Write next to the target and rename into place, so Claude never reads a partial record. */
function writeRecord(action: Exclude<Action, { kind: 'quarantine' }>): boolean {
  assertRealDir(action.folder.path);
  const target = join(action.folder.path, `${action.sessionId}.json`);
  const tmp = join(action.folder.path, `.baton-${randomBytes(6).toString('hex')}.partial`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(action.record, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  utimesSync(tmp, new Date(), new Date(action.mtimeMs));
  const current = (() => { try { return lstatSync(target).mtimeMs; } catch { return null; } })();
  // Claude wrote the file since we looked: leave its version.
  if (current !== (action.kind === 'create' ? null : action.expectMtimeMs)) {
    rmSync(tmp, { force: true });
    return false;
  }
  renameSync(tmp, target);
  return true;
}

function quarantine(action: Extract<Action, { kind: 'quarantine' }>, work: string, stamp: string): boolean {
  assertRealDir(action.folder.path);
  if ((() => { try { return lstatSync(action.file).mtimeMs; } catch { return null; } })() !== action.expectMtimeMs) return false;
  const dest = join(work, 'quarantine', stamp, action.folder.account, action.folder.org);
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  renameSync(action.file, join(dest, `${action.sessionId}.json`));
  for (const id of action.tombstones) {
    try {
      const fd = openSync(join(action.folder.path, `deleted_${id}`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeSync(fd, String(action.stamp));
      closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return true;
}

export function applySync(paths: DesktopPaths, plan: SyncPlan, now: Date): SyncResult {
  const result: SyncResult = { created: 0, updated: 0, quarantined: 0, detached: 0, attached: 0, raced: 0 };
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const added = new Set<string>();
  for (const action of plan.actions) {
    const done = action.kind === 'quarantine' ? quarantine(action, paths.work, stamp) : writeRecord(action);
    if (!done) {
      result.raced++;
      continue;
    }
    if (action.kind === 'create') result.created++;
    else if (action.kind === 'update') result.updated++;
    else if (action.kind === 'quarantine') result.quarantined++;
    else if (action.kind === 'detach') result.detached++;
    else result.attached++;
    if (action.kind === 'detach' || (action.kind !== 'quarantine' && action.detaches)) added.add(action.sessionId);
  }
  // Read the list only now: the creates-only watcher may have added to it while a long pass ran.
  const detached = readDetached(paths);
  for (const id of added) detached.add(id);
  for (const id of plan.reattached) detached.delete(id);
  if (result.detached || result.created || result.updated || plan.reattached.length) {
    mkdirSync(paths.work, { recursive: true, mode: 0o700 });
    writeFileSync(paths.detached, `${JSON.stringify({ sessions: [...detached].sort() }, null, 2)}\n`, { mode: 0o600 });
  }
  return result;
}

export function writeOptions(paths: DesktopPaths, options: { flatSidebar: boolean }): void {
  mkdirSync(paths.work, { recursive: true, mode: 0o700 });
  // Keep the other settings (sshSessions) in the file.
  const current = readJson(paths.options);
  const kept = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  writeFileSync(paths.options, `${JSON.stringify({ ...kept, ...options }, null, 2)}\n`, { mode: 0o600 });
}

/** A full copy of the session store, taken before the first sync. */
export function backupStore(paths: DesktopPaths, now: Date): string {
  const dest = join(paths.work, 'backups', now.toISOString().replace(/[:.]/g, '-'));
  mkdirSync(join(paths.work, 'backups'), { recursive: true, mode: 0o700 });
  cpSync(paths.store, dest, { recursive: true, verbatimSymlinks: true });
  return dest;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function agentPlist(launcher: string, batonHome: string, errorLog: string): string {
  return plist(AGENT_LABEL, [launcher, 'desktop', 'sync', '--quiet'], batonHome, errorLog, `  <key>StartInterval</key>
  <integer>${SYNC_INTERVAL_SECONDS}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
`);
}

/**
 * The watcher stays running (KeepAlive) and exists to be quick. Without `Interactive`, launchd limits an
 * agent's CPU and disk priority, and on a Mac that is swapping a pass then waits seconds for each read.
 */
export function watchPlist(launcher: string, batonHome: string, errorLog: string): string {
  return plist(WATCH_LABEL, [launcher, 'desktop', 'watch'], batonHome, errorLog, `  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
`);
}

function plist(label: string, argv: string[], batonHome: string, errorLog: string, schedule: string): string {
  const args = argv.map((a) => `    <string>${xml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`baton desktop enable\`; \`baton desktop disable\` removes it. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>BATON_HOME</key>
    <string>${xml(batonHome)}</string>
  </dict>
${schedule}  <key>StandardErrorPath</key>
  <string>${xml(errorLog)}</string>
</dict>
</plist>
`;
}
