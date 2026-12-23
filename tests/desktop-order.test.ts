import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureHome } from '../src/config.ts';
import { desktopPaths, type DesktopPaths } from '../src/desktop.ts';
import { applyOrder, mergeOrder, noteOrder, oneMove, orderFiles, planOrder, runOrder, ORDER_PREFIX, type OrderMemory } from '../src/desktop-order.ts';
import { startWatcher } from '../src/desktop-watch.ts';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const ORG = '00000000-0000-4000-8000-0000000000f1';
const MINE = ['/Users/me/claude-super-supervisor', 'benatsf/gbfs-crm', 'benatsf/growth-os', '/Users/me/sales-os', 'benatsf/lempile'];

function fixture(orders: Record<string, string[]>, open = A, extra: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-order-')));
  const home = join(root, '.baton');
  ensureHome(home);
  const paths = desktopPaths({ HOME: root }, home, join(root, '.claude', 'projects'));
  for (const account of [A, B, C]) mkdirSync(join(paths.store, account, ORG), { recursive: true });
  const prefs: Record<string, unknown> = {
    'dframe-code-sections': Object.fromEntries([A, B, C].map((a) => [`${a}/${ORG}`, { sections: [] }])),
    'starred-session-groups': [],
    ...extra,
  };
  for (const [account, order] of Object.entries(orders)) prefs[ORDER_PREFIX + account] = order;
  const files = orderFiles(paths);
  // Claude writes its preferences with two-space indents and no final newline.
  writeFileSync(files.config, JSON.stringify({ mcpServers: { x: { command: 'y' } }, preferences: { sidebarMode: 'epitaxy', epitaxyPrefs: prefs } }, null, 2));
  writeFileSync(files.appConfig, JSON.stringify({ lastKnownAccountUuid: open }, null, 2));
  return { root, home, paths, files };
}

const prefsOf = (paths: DesktopPaths) => (JSON.parse(readFileSync(orderFiles(paths).config, 'utf8')) as { preferences: { epitaxyPrefs: Record<string, unknown> } }).preferences.epitaxyPrefs;
/** Saves the preferences as Claude does: whole, with these orders and no others. */
function claudeSaves(paths: DesktopPaths, orders: Record<string, string[]>, account?: string) {
  const files = orderFiles(paths);
  const doc = JSON.parse(readFileSync(files.config, 'utf8')) as { preferences: { epitaxyPrefs: Record<string, unknown> } };
  const prefs = doc.preferences.epitaxyPrefs;
  for (const key of Object.keys(prefs)) if (key.startsWith(ORDER_PREFIX)) delete prefs[key];
  for (const [id, order] of Object.entries(orders)) prefs[ORDER_PREFIX + id] = order;
  writeFileSync(files.config, JSON.stringify(doc, null, 2));
  if (account) writeFileSync(files.appConfig, JSON.stringify({ lastKnownAccountUuid: account }));
}
const recorded = (paths: DesktopPaths) => (JSON.parse(readFileSync(orderFiles(paths).state, 'utf8')) as { order: string[] }).order;
const everyone = (order: string[]) => ({ [A]: order, [B]: order, [C]: order });
const AZ = ['benatsf/gbfs-crm', 'benatsf/growth-os', 'benatsf/lempile', '/Users/me/claude-super-supervisor', '/Users/me/sales-os'];
const closed = () => false;
const open = () => true;

test('order: the open account\'s order goes to every account that has none, and nothing else changes', () => {
  const { paths, files } = fixture({ [A]: MINE });
  const before = readFileSync(files.config, 'utf8');
  const plan = planOrder(paths);
  assert.deepEqual(plan.accounts, [A, B, C]);
  assert.deepEqual(plan.order, MINE);
  assert.deepEqual(plan.changes, [B, C]);
  const result = applyOrder(paths, plan, closed);
  assert.equal(result.written, 2);
  const after = readFileSync(files.config, 'utf8');
  const prefs = prefsOf(paths);
  for (const account of [A, B, C]) assert.deepEqual(prefs[ORDER_PREFIX + account], MINE);
  // Byte for byte the same file apart from the two new keys, in Claude's own format.
  const doc = JSON.parse(after) as { preferences: { epitaxyPrefs: Record<string, unknown> } };
  delete doc.preferences.epitaxyPrefs[ORDER_PREFIX + B];
  delete doc.preferences.epitaxyPrefs[ORDER_PREFIX + C];
  assert.equal(JSON.stringify(doc, null, 2), before);
  assert.ok(!after.endsWith('\n'));
  assert.deepEqual((JSON.parse(readFileSync(files.state, 'utf8')) as { order: string[] }).order, MINE);
  assert.deepEqual(planOrder(paths).changes, []);
});

test('order: nothing is written while Claude is open, because it would overwrite the change', () => {
  const { paths, files } = fixture({ [A]: MINE });
  const before = readFileSync(files.config, 'utf8');
  const result = applyOrder(paths, planOrder(paths), open);
  assert.equal(result.written, 0);
  assert.match(result.skipped ?? '', /Claude is open/);
  assert.equal(readFileSync(files.config, 'utf8'), before);
});

test('order: after a pass, a folder you dragged in the open account wins, whatever the others hold', () => {
  const { paths } = fixture({ [A]: MINE });
  applyOrder(paths, planOrder(paths), closed);
  const moved = [MINE[2]!, ...MINE.filter((_, i) => i !== 2)];
  claudeSaves(paths, { [A]: MINE, [B]: [...MINE].reverse(), [C]: moved }, C);
  const plan = planOrder(paths);
  assert.deepEqual(plan.order, moved);
  assert.match(plan.source ?? '', /open account/);
  assert.equal(applyOrder(paths, plan, closed).written, 2);
  for (const account of [A, B, C]) assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + account], moved);
});

test('order: Claude\'s own order after an account switch never replaces yours', () => {
  const { paths } = fixture({ [A]: MINE });
  applyOrder(paths, planOrder(paths), closed);
  // Signing out drops every account's order; the next account then gets Claude's A→Z order.
  claudeSaves(paths, { [B]: AZ }, B);
  const plan = planOrder(paths);
  assert.deepEqual(plan.order, MINE);
  assert.equal(plan.source, 'last pass');
  assert.equal(applyOrder(paths, plan, closed).written, 3);
  for (const account of [A, B, C]) assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + account], MINE);
});

test('order: no account keeps an order after a switch: every account gets yours back', () => {
  const { paths } = fixture({ [A]: MINE });
  applyOrder(paths, planOrder(paths), closed);
  claudeSaves(paths, {}, B);
  assert.equal(applyOrder(paths, planOrder(paths), closed).written, 3);
  for (const account of [A, B, C]) assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + account], MINE);
});

test('order: each drag is recorded while Claude runs, and an older order in another account does not undo it', () => {
  const { paths } = fixture({ [A]: MINE });
  applyOrder(paths, planOrder(paths), closed);
  const memory: OrderMemory = {};
  assert.equal(noteOrder(paths, memory), null, 'first look');
  const first = [MINE[4]!, ...MINE.slice(0, 4)];
  claudeSaves(paths, { ...everyone(MINE), [A]: first });
  assert.deepEqual(noteOrder(paths, memory), first);
  assert.equal(noteOrder(paths, memory), null, 'the same save again');
  // B was never reordered: it still has the order from before the drag.
  claudeSaves(paths, { ...everyone(MINE), [A]: first }, B);
  assert.equal(noteOrder(paths, memory), null);
  assert.deepEqual(planOrder(paths).order, first);
  assert.equal(applyOrder(paths, planOrder(paths), closed).written, 2);
  assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + B], first);
});

test('order: a reset, or a drag in an account that shows another order, is not recorded', () => {
  const { paths } = fixture({ [A]: MINE });
  applyOrder(paths, planOrder(paths), closed);
  const memory: OrderMemory = {};
  noteOrder(paths, memory);
  claudeSaves(paths, {}, B);
  assert.equal(noteOrder(paths, memory), null);
  claudeSaves(paths, { [B]: AZ });
  assert.equal(noteOrder(paths, memory), null, 'the A→Z order of the next account');
  claudeSaves(paths, { [B]: [AZ[4]!, ...AZ.slice(0, 4)] });
  assert.equal(noteOrder(paths, memory), null, 'a drag on top of the A→Z order');
  assert.deepEqual(recorded(paths), MINE);

  const same: OrderMemory = {};
  claudeSaves(paths, everyone(MINE), A);
  noteOrder(paths, same);
  claudeSaves(paths, { ...everyone(MINE), [A]: AZ });
  assert.equal(noteOrder(paths, same), null, 'a reset in the same account');
  assert.deepEqual(recorded(paths), MINE);
});

test('order: one folder moved, and folders an account does not show keep their place', () => {
  assert.ok(oneMove(['a', 'b', 'c', 'd'], ['b', 'c', 'd', 'a']));
  assert.ok(oneMove(['a', 'b', 'c', 'd'], ['c', 'a', 'd']), 'c moved, b not listed');
  assert.ok(!oneMove(['a', 'b', 'c', 'd'], ['d', 'c', 'b', 'a']));
  assert.ok(!oneMove(['a', 'b', 'c'], ['a', 'b', 'new', 'c']), 'a new folder is not a move');
  assert.deepEqual(mergeOrder(['c', 'a', 'd'], ['a', 'b', 'c', 'd']), ['c', 'a', 'b', 'd']);
  assert.deepEqual(mergeOrder(['b', 'c'], ['a', 'b', 'c']), ['a', 'b', 'c']);
});

test('order: the watcher records a drag while Claude runs and gives it to every account when it quits', async () => {
  const { paths, home } = fixture({ [A]: MINE });
  applyOrder(paths, planOrder(paths), closed);
  let running = true;
  const watcher = startWatcher({ paths, home, rescanMs: 60_000, appPollMs: 25, claudePid: () => (running ? 4242 : null), alive: () => running });
  const until = async (ok: () => boolean) => {
    const started = Date.now();
    while (!ok() && Date.now() - started < 3_000) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(ok());
  };
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const one = [MINE[4]!, ...MINE.slice(0, 4)];
    const two = [one[1]!, one[0]!, ...one.slice(2)];
    claudeSaves(paths, { ...everyone(MINE), [A]: one });
    await until(() => recorded(paths)[0] === one[0]);
    claudeSaves(paths, { ...everyone(MINE), [A]: two });
    await until(() => recorded(paths)[0] === two[0]);
    // Then you switch accounts: Claude drops every order and saves its own for the next account.
    claudeSaves(paths, { [B]: AZ }, B);
    await new Promise((resolve) => setTimeout(resolve, 150));
    running = false;
    await until(() => JSON.stringify(prefsOf(paths)[ORDER_PREFIX + B]) === JSON.stringify(two));
    for (const account of [A, B, C]) assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + account], two);
  } finally {
    watcher.stop();
  }
});

test('order: with no account open and none saved yet, the longest order is used', () => {
  const { paths } = fixture({ [B]: MINE.slice(0, 2), [C]: MINE }, 'dddddddd-0000-4000-8000-000000000004');
  const plan = planOrder(paths);
  assert.deepEqual(plan.order, MINE);
  assert.deepEqual(plan.changes, [A, B]);
});

test('order: no saved order anywhere means nothing to do', () => {
  const { paths, files } = fixture({});
  const before = readFileSync(files.config, 'utf8');
  const run = runOrder(paths, join(paths.work, '..'), closed);
  assert.equal(run.plan.order, null);
  assert.equal(run.result?.written, 0);
  assert.equal(readFileSync(files.config, 'utf8'), before);
});

test('order: a preferences file in another format is left alone', () => {
  const { paths, files } = fixture({ [A]: MINE });
  const compact = JSON.stringify(JSON.parse(readFileSync(files.config, 'utf8')));
  writeFileSync(files.config, compact);
  const plan = planOrder(paths);
  assert.match(plan.skipped ?? '', /format/);
  assert.equal(applyOrder(paths, plan, closed).written, 0);
  assert.equal(readFileSync(files.config, 'utf8'), compact);
});

test('order: a file Claude saved after the plan is not overwritten', () => {
  const { paths, files } = fixture({ [A]: MINE });
  const plan = planOrder(paths);
  const changed = JSON.stringify({ mcpServers: {}, preferences: { epitaxyPrefs: { [ORDER_PREFIX + A]: MINE, newer: true } } }, null, 2);
  writeFileSync(files.config, changed);
  const result = applyOrder(paths, plan, closed);
  assert.equal(result.raced, true);
  assert.equal(readFileSync(files.config, 'utf8'), changed);
});

test('order: the watcher gives every account the order within a second of Claude quitting', async () => {
  const { paths, home } = fixture({ [A]: MINE });
  let running = true;
  const watcher = startWatcher({ paths, home, rescanMs: 60_000, appPollMs: 50, claudePid: () => (running ? 4242 : null), alive: () => running });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(prefsOf(paths)[ORDER_PREFIX + B], undefined, 'written while Claude was open');
    running = false;
    const started = Date.now();
    while (prefsOf(paths)[ORDER_PREFIX + C] === undefined && Date.now() - started < 3_000) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + B], MINE);
    assert.deepEqual(prefsOf(paths)[ORDER_PREFIX + C], MINE);
    assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
  } finally {
    watcher.stop();
  }
});
