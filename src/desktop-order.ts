import { readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { appendLog } from './context.ts';
import type { DesktopPaths } from './desktop.ts';

/**
 * The order of the folder groups in the Code-tab sidebar. Claude saves it per account, in its
 * preferences file under `code-projects-order.<account id>`, when you drag a folder. Accounts where
 * you never dragged anything fall back to Claude's default order, so after a switch the folders are
 * shuffled. batonpass gives every account the same order.
 *
 * Claude keeps its preferences in memory and writes them back whole, so a change made while it runs
 * is lost at its next save. The order is therefore only written while Claude is closed (the watcher
 * notices it quit, within about half a second), and Claude reads it for every account at its next
 * launch.
 */
export const ORDER_PREFIX = 'code-projects-order.';
const ACCOUNT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface OrderFiles {
  /** Claude's preferences file (`preferences.epitaxyPrefs` holds the orders). */
  config: string;
  /** Claude's app state (`lastKnownAccountUuid`: the account open now, or last). */
  appConfig: string;
  /** batonpass's record of the order it last gave every account. */
  state: string;
}

export function orderFiles(paths: DesktopPaths): OrderFiles {
  const claude = dirname(paths.store);
  return {
    config: join(claude, 'claude_desktop_config.json'),
    appConfig: join(claude, 'config.json'),
    state: join(paths.work, 'projects-order.json'),
  };
}

export interface OrderPlan {
  /** Why nothing can be planned: no preferences yet, or a file batonpass would not write back unchanged. */
  skipped?: string;
  /** Every account signed in to the Code tab on this Mac. */
  accounts: string[];
  /** The order every account gets; null while no account has one. */
  order: string[] | null;
  /** Which account it was taken from, or "last pass". */
  source?: string;
  /** Accounts whose saved order differs from `order`, or that have none. */
  changes: string[];
  /** The file as read: the write is refused if Claude saved it since. */
  read?: { mtimeMs: number; size: number; raw: string };
}

export interface OrderResult {
  written: number;
  raced?: boolean;
  skipped?: string;
}

const isOrder = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
const same = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  a !== undefined && b !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Which order every account should have. The first time, it is the order of the account open now
 * (else the one that lists the most folders). After that, an account whose order differs from the
 * one batonpass last gave everyone was changed by you: its order wins, the open account's first.
 */
export function planOrder(paths: DesktopPaths): OrderPlan {
  const files = orderFiles(paths);
  const plan: OrderPlan = { accounts: [], order: null, changes: [] };
  let raw: string;
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(files.config);
    raw = readFileSync(files.config, 'utf8');
  } catch {
    return { ...plan, skipped: 'no Claude preferences file' };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { ...plan, skipped: 'the Claude preferences file is not valid JSON' };
  }
  // Only a file that batonpass writes back byte for byte, apart from the orders it sets.
  const trailing = raw.endsWith('\n') ? '\n' : '';
  if (JSON.stringify(doc, null, 2) + trailing !== raw) return { ...plan, skipped: 'the Claude preferences file is not in the format batonpass rewrites' };
  const prefs = isObject(doc) && isObject(doc.preferences) ? doc.preferences.epitaxyPrefs : undefined;
  if (!isObject(prefs)) return { ...plan, skipped: 'no sidebar preferences yet' };

  const accounts = new Set<string>();
  try {
    for (const name of readdirSync(paths.store)) if (ACCOUNT.test(name)) accounts.add(name);
  } catch {
    // No session store yet: the preferences still name the accounts.
  }
  for (const key of Object.keys(prefs)) {
    if (key.startsWith(ORDER_PREFIX) && ACCOUNT.test(key.slice(ORDER_PREFIX.length))) accounts.add(key.slice(ORDER_PREFIX.length));
  }
  const sections = prefs['dframe-code-sections'];
  if (isObject(sections)) {
    for (const key of Object.keys(sections)) {
      const account = key.split('/')[0] ?? '';
      if (ACCOUNT.test(account)) accounts.add(account);
    }
  }
  plan.accounts = [...accounts].sort();

  const orders = new Map<string, string[]>();
  for (const account of plan.accounts) {
    const value = prefs[ORDER_PREFIX + account];
    if (isOrder(value)) orders.set(account, value);
  }
  const app = readJson(files.appConfig);
  const open = isObject(app) && typeof app.lastKnownAccountUuid === 'string' ? app.lastKnownAccountUuid : undefined;
  const state = readJson(files.state);
  const last = isObject(state) && isOrder(state.order) ? state.order : undefined;

  const pick = (account: string, why: string) => {
    plan.order = orders.get(account)!;
    plan.source = why;
  };
  if (last === undefined) {
    if (open && orders.has(open)) pick(open, `open account ${open}`);
    else {
      const longest = [...orders.entries()].sort((x, y) => y[1].length - x[1].length)[0];
      if (longest) pick(longest[0], `account ${longest[0]}`);
    }
  } else {
    const changed = [...orders.keys()].filter((account) => !same(orders.get(account), last));
    if (open && changed.includes(open)) pick(open, `open account ${open}`);
    else if (changed[0] !== undefined) pick(changed[0], `account ${changed[0]}`);
    else {
      plan.order = last;
      plan.source = 'last pass';
    }
  }
  if (plan.order) plan.changes = plan.accounts.filter((account) => !same(orders.get(account), plan.order!));
  plan.read = { mtimeMs: st.mtimeMs, size: st.size, raw };
  return plan;
}

function saveState(file: string, order: string[]): void {
  const state = readJson(file);
  if (isObject(state) && isOrder(state.order) && same(state.order, order)) return;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.partial`;
  writeFileSync(tmp, `${JSON.stringify({ order, at: new Date().toISOString() }, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Claude's main process id, or null when it is not running. Throws when `ps` fails. */
export function claudePid(): number | null {
  const ps = spawnSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' });
  if (ps.status !== 0) throw new Error('ps failed');
  for (const line of ps.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*\/Claude\.app\/Contents\/MacOS\/Claude)\s*$/.exec(line);
    if (match) return Number(match[1]);
  }
  return null;
}

const claudeOpen = () => {
  try {
    return claudePid() !== null;
  } catch {
    return true;
  }
};

/** Writes the planned order into every account that lacks it, only while Claude is closed. */
export function applyOrder(paths: DesktopPaths, plan: OrderPlan, appRunning: () => boolean = claudeOpen): OrderResult {
  if (plan.skipped) return { written: 0, skipped: plan.skipped };
  if (!plan.order || !plan.read) return { written: 0, skipped: 'no account has a folder order yet' };
  const files = orderFiles(paths);
  if (!plan.changes.length) {
    saveState(files.state, plan.order);
    return { written: 0 };
  }
  if (appRunning()) return { written: 0, skipped: 'Claude is open: the order is written when it is closed' };
  const doc = JSON.parse(plan.read.raw) as { preferences: { epitaxyPrefs: Record<string, unknown> } };
  for (const account of plan.changes) doc.preferences.epitaxyPrefs[ORDER_PREFIX + account] = [...plan.order];
  const out = JSON.stringify(doc, null, 2) + (plan.read.raw.endsWith('\n') ? '\n' : '');
  const tmp = `${files.config}.baton-${process.pid}.partial`;
  writeFileSync(tmp, out, { mode: statSync(files.config).mode & 0o777 });
  const now = statSync(files.config);
  if (now.mtimeMs !== plan.read.mtimeMs || now.size !== plan.read.size || appRunning()) {
    unlinkSync(tmp);
    return { written: 0, raced: true };
  }
  renameSync(tmp, files.config);
  saveState(files.state, plan.order);
  return { written: plan.changes.length };
}

/** Plan and apply, logging what was written. */
export function runOrder(paths: DesktopPaths, home: string, appRunning?: () => boolean, dryRun = false): { plan: OrderPlan; result?: OrderResult } {
  const plan = planOrder(paths);
  if (dryRun) return { plan };
  const result = applyOrder(paths, plan, appRunning);
  if (result.written || result.raced) appendLog(home, 'desktop-order', { written: result.written, raced: Boolean(result.raced), source: plan.source, folders: plan.order?.length ?? 0 });
  return { plan, result };
}
