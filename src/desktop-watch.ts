import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { appendLog } from './context.ts';
import { applySync, planCreates, type DesktopPaths, type SyncResult } from './desktop.ts';
import { tryLock } from './lock.ts';

/** Lock held for the duration of one creates-only pass, by the watcher and by `sync --creates-only`. */
export const CREATE_LOCK = 'desktop-create.lock';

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
export function runCreates(paths: DesktopPaths, home: string, now: Date, dryRun = false): CreatesRun {
  const lock = tryLock(join(home, 'locks', CREATE_LOCK));
  if (!lock) return { busy: true };
  try {
    const plan = planCreates(paths, now.getTime());
    if (dryRun || !plan.actions.length) return { busy: false, plan };
    const result = applySync(paths, plan, now);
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
 * 200 ms after the last change. A 15 s rescan covers missed events, a store that did not exist yet
 * and a watcher that died. Errors are reported and never end the process.
 */
export function startWatcher(options: WatchOptions): Watcher {
  const { paths, home } = options;
  const debounceMs = options.debounceMs ?? 200;
  const rescanMs = options.rescanMs ?? 15_000;
  const retryMs = options.retryMs ?? 500;
  const freshRetryMs = options.freshRetryMs ?? 500;
  const now = options.now ?? (() => new Date());
  let fsw: FSWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let dirty = false;
  let stopped = false;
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
      const run = runCreates(paths, home, now());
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
    if (fsw || stopped) return;
    try {
      fsw = watch(paths.store, { recursive: true, persistent: true }, (_event, name) => {
        // A record file appearing, or a new account/org folder. Our own `.partial` temp files do not count.
        const rel = name === null ? '' : String(name);
        if (!rel || rel.split('/').length < 3 || /(^|\/)local_[^/]*\.json$/.test(rel)) schedule(debounceMs);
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
      if (timer) clearTimeout(timer);
      timer = null;
      fsw?.close();
      fsw = null;
      for (const w of waiters.splice(0)) w();
    },
  };
}
