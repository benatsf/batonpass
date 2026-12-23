import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { appendLog } from './context.ts';
import { applySync, planCreates, readCreateOptions, type DesktopPaths, type JudgedRecords, type SyncResult } from './desktop.ts';
import { claudePid, noteOrder, orderFiles, runOrder, type OrderMemory } from './desktop-order.ts';
import { tryLock } from './lock.ts';

/** Lock held for the duration of one creates-only pass, by the watcher and by `sync --creates-only`. */
export const CREATE_LOCK = 'desktop-create.lock';

const RECORD = /(^|\/)local_[^/]*\.json$/;

export type CreatesRun =
  | { busy: true }
  | { busy: false; plan: ReturnType<typeof planCreates>; result?: SyncResult };

/**
 * One creates-only pass under its own lock. It does not use the full sync's lock: the full pass can
 * hold that for 15 s or more, and a create must not wait for it. A create is safe next to a full pass
 * because `writeRecord` refuses to replace a file that appeared since the plan (counted as raced),
 * and a record being created is absent from that folder, so no full-pass update, detach, attach or
 * quarantine of that same file can be pending.
 */
export function runCreates(paths: DesktopPaths, home: string, now: Date, dryRun = false, judged?: JudgedRecords): CreatesRun {
  const lock = tryLock(join(home, 'locks', CREATE_LOCK));
  if (!lock) return { busy: true };
  try {
    const plan = planCreates(paths, now.getTime(), readCreateOptions(paths), judged);
    if (dryRun || !plan.actions.length) return { busy: false, plan };
    const result = applySync(paths, plan, now);
    // The copies just written are known too: their own events must not start another pass.
    for (const action of plan.actions) if (action.kind === 'create') plan.scan.listed.add(`${action.folder.account}/${action.folder.org}/${action.sessionId}.json`);
    if (result.created || result.raced) appendLog(home, 'desktop-sync', { ...result, via: 'creates-only' });
    return { busy: false, plan, result };
  } finally {
    lock.release();
  }
}

export interface WatchOptions {
  paths: DesktopPaths;
  home: string;
  debounceMs?: number;
  rescanMs?: number;
  /** How long to wait before trying again when another creates pass holds the lock. */
  retryMs?: number;
  /** How soon to look again when a new session still waits for its transcript. */
  freshRetryMs?: number;
  /**
   * How often to look at the account folders' own timestamps for a new record (0 turns this off).
   * macOS can deliver file events many seconds late when its event service is overloaded. Default 500 ms.
   */
  lookMs?: number;
  /** Listen to file events (tests turn it off to check `lookMs` alone). Default true. */
  events?: boolean;
  /**
   * How often to check that Claude still runs, to give every account the same folder order in the
   * gap after it quits (0 turns this off). Default 500 ms.
   */
  appPollMs?: number;
  /** Claude's main process id, or null when it is closed (tests replace it). */
  claudePid?: () => number | null;
  /** Whether a process id is still alive (tests replace it). */
  alive?: (pid: number) => boolean;
  /** Called after each creates pass (tests count them). */
  onPass?: () => void;
  now?: () => Date;
  onError?: (error: unknown) => void;
}

export interface Watcher {
  /** Ask for a pass (debounced). */
  poke(): void;
  /** Resolves when no pass is running or pending. */
  idle(): Promise<void>;
  stop(): void;
}

/**
 * Watches the session store (FSEvents on macOS, recursive) and runs the creates-only pass about
 * 200 ms after a record file it has not seen appears. It also looks at the folders' timestamps every
 * half second, so late events do not hold a new session back. A one-minute rescan covers a store that
 * did not exist yet and a watcher that died. Errors are reported and never end the process.
 */
export function startWatcher(options: WatchOptions): Watcher {
  const { paths, home } = options;
  const debounceMs = options.debounceMs ?? 200;
  const rescanMs = options.rescanMs ?? 60_000;
  const retryMs = options.retryMs ?? 500;
  const freshRetryMs = options.freshRetryMs ?? 500;
  const lookMs = options.lookMs ?? 500;
  const appPollMs = options.appPollMs ?? 500;
  const findClaude = options.claudePid ?? claudePid;
  const alive = options.alive ?? processAlive;
  const now = options.now ?? (() => new Date());
  let fsw: FSWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let dirty = false;
  let stopped = false;
  // Record files seen at the last pass. Claude re-saves its records many times a minute; a save of one
  // of these cannot make a session missing anywhere, so only a file not seen before starts a pass.
  let known = new Set<string>();
  let folders: Array<{ account: string; org: string }> = [];
  const judged: JudgedRecords = new Map();
  const stamps = new Map<string, number>();
  const waiters: Array<() => void> = [];

  const settle = () => {
    if (running || timer || dirty) return;
    for (const w of waiters.splice(0)) w();
  };

  // A pending pass is never pushed back: Claude saves records almost constantly, and a debounce that
  // restarted on every event could wait until the rescan. The first event fixes when the pass runs.
  const schedule = (ms: number) => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void pass();
    }, ms);
  };

  async function pass(): Promise<void> {
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      const run = runCreates(paths, home, now(), false, judged);
      options.onPass?.();
      if (!run.busy) {
        known = run.plan.scan.listed;
        folders = run.plan.layout.folders;
      }
      if (run.busy) schedule(retryMs);
      // A new session whose transcript is not written yet: look again shortly, not at the next event.
      else if (run.plan.scan.waiting > 0) schedule(freshRetryMs);
    } catch (error) {
      options.onError?.(error);
    } finally {
      running = false;
      if (dirty) {
        dirty = false;
        schedule(debounceMs);
      }
      settle();
    }
  }

  const attach = () => {
    if (fsw || stopped || options.events === false) return;
    try {
      fsw = watch(paths.store, { recursive: true, persistent: true }, (_event, name) => {
        // A record file appearing, or a new account/org folder. Our own `.partial` temp files do not count.
        const rel = name === null ? '' : String(name);
        if (!rel || rel.split('/').length < 3 || (RECORD.test(rel) && !known.has(rel))) schedule(debounceMs);
      });
      fsw.on('error', (error) => {
        options.onError?.(error);
        fsw?.close();
        fsw = null;
      });
    } catch (error) {
      // The store is not there yet: the rescan tries again.
      fsw = null;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onError?.(error);
    }
  };

  // Adding a file changes its folder's timestamp: list only the folders where that happened.
  const look = () => {
    if (stopped || running || timer) return;
    for (const { account, org } of folders) {
      const folder = `${account}/${org}`;
      try {
        const stamp = statSync(join(paths.store, folder)).mtimeMs;
        if (stamps.get(folder) === stamp) continue;
        stamps.set(folder, stamp);
        if (readdirSync(join(paths.store, folder)).some((name) => RECORD.test(name) && !known.has(`${folder}/${name}`))) schedule(debounceMs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onError?.(error);
      }
    }
  };
  const lookTimer = lookMs > 0 ? setInterval(look, lookMs) : null;

  // While Claude runs, record each folder you drag, as Claude saves it.
  let memory: OrderMemory = {};
  let saved = '';
  const noteDrag = () => {
    const files = orderFiles(paths);
    const stamp = [files.config, files.appConfig].map((file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0).join();
    if (stamp === saved) return;
    saved = stamp;
    const order = noteOrder(paths, memory);
    if (order) appendLog(home, 'desktop-order', { recorded: order.length, account: memory.account });
  };

  // Claude's preferences can only be changed while it is closed: watch for it to quit.
  let pid: number | null | undefined;
  let ticks = 0;
  const appTick = () => {
    if (stopped) return;
    try {
      if (typeof pid === 'number') {
        if (alive(pid)) return noteDrag();
        pid = null;
      } else if (pid === null && ticks++ % 4 !== 0) {
        return;
      }
      const found = findClaude();
      if (found !== null) {
        pid = found;
        memory = {};
        saved = '';
        return noteDrag();
      }
      pid = null;
      runOrder(paths, home, () => findClaude() !== null);
    } catch (error) {
      options.onError?.(error);
    }
  };
  const appTimer = appPollMs > 0 ? setInterval(appTick, appPollMs) : null;

  attach();
  const rescan = setInterval(() => {
    attach();
    schedule(0);
  }, rescanMs);
  schedule(0);

  return {
    poke: () => schedule(debounceMs),
    idle: () => new Promise((resolve) => {
      waiters.push(resolve);
      settle();
    }),
    stop() {
      stopped = true;
      clearInterval(rescan);
      if (lookTimer) clearInterval(lookTimer);
      if (appTimer) clearInterval(appTimer);
      if (timer) clearTimeout(timer);
      timer = null;
      fsw?.close();
      fsw = null;
      for (const w of waiters.splice(0)) w();
    },
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
