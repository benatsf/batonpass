import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureIO, main } from '../src/cli.ts';
import { ensureHome } from '../src/config.ts';
import { agentPlist, AGENT_LABEL, WATCH_LABEL, watchPlist, applySync, desktopPaths, planCreates, planSync, portable, readInits, readOptions, writeOptions, type DesktopPaths, type JudgedRecords, type SyncOptions } from '../src/desktop.ts';
import { tryLock } from '../src/lock.ts';
import { runCreates, startWatcher } from '../src/desktop-watch.ts';

type Pair = { account: string; org: string };
const A: Pair = { account: 'aaaaaaaa-0000-4000-8000-000000000001', org: 'aaaaaaaa-0000-4000-8000-0000000000a1' };
const B: Pair = { account: 'bbbbbbbb-0000-4000-8000-000000000002', org: 'bbbbbbbb-0000-4000-8000-0000000000b2' };
const C: Pair = { account: 'cccccccc-0000-4000-8000-000000000003', org: 'cccccccc-0000-4000-8000-0000000000c3' };
const NOW = new Date('2026-10-07T20:00:00').getTime();
const MIN = 60_000;

function fixture(root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-desktop-')))) {
  const home = join(root, '.baton');
  ensureHome(home);
  const paths = desktopPaths({ HOME: root }, home, join(root, '.claude', 'projects'));
  return { root, home, paths };
}

const dir = (paths: DesktopPaths, p: Pair) => join(paths.store, p.account, p.org);

function folder(paths: DesktopPaths, p: Pair): string {
  mkdirSync(dir(paths, p), { recursive: true });
  return dir(paths, p);
}

function record(paths: DesktopPaths, p: Pair, rec: Record<string, unknown>, mtime: number): string {
  const file = join(folder(paths, p), `${rec.sessionId}.json`);
  writeFileSync(file, JSON.stringify(rec));
  utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

function transcript(paths: DesktopPaths, cli: string, mtime = NOW - 60 * MIN): void {
  const project = join(paths.projects, '-Users-me-web');
  mkdirSync(project, { recursive: true });
  const file = join(project, `${cli}.jsonl`);
  writeFileSync(file, '{}\n');
  utimesSync(file, new Date(mtime), new Date(mtime));
}

const stamp = (ms: number) => {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** Claude's main.log: each entry is a sidebar load for an account/org pair. */
function log(paths: DesktopPaths, loads: Array<[number, Pair]>): void {
  const file = paths.logs.at(-1)!;
  mkdirSync(join(file, '..'), { recursive: true });
  const lines = loads.map(([at, p]) => `${stamp(at)} [info] [LocalSessionManager] Initialization succeeded — accountId=${p.account}, orgId=${p.org}, existingSessions=0`);
  writeFileSync(file, `${stamp(NOW - 300 * MIN)} [info] unrelated line\n${lines.join('\n')}\n`);
}

const session = (n: number, extra: Record<string, unknown> = {}) => ({
  sessionId: `local_0000000${n}-0000-4000-8000-000000000000`,
  cliSessionId: `1111111${n}-0000-4000-8000-000000000000`,
  title: `Session ${n}`,
  cwd: '/Users/me/web',
  ...extra,
});

const stem = (rec: { sessionId: string }) => rec.sessionId.replace(/^local_/, '');
/** Claude running, flat sidebar off: the defaults these tests assume unless they say otherwise. */
const planFor = (paths: DesktopPaths, now: number, options: Partial<SyncOptions> = {}) =>
  planSync(paths, now, { flat: false, detached: new Set(), running: true, ...options });
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

/** A signed in at 19:00 (now loaded); B was loaded before that. */
function twoAccounts(paths: DesktopPaths): void {
  folder(paths, A);
  folder(paths, B);
  log(paths, [[NOW - 120 * MIN, B], [NOW - 60 * MIN, A]]);
}

test('copies a session into the other account without the fields owned by its account', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = session(1, {
    bridgeSessionIds: ['cse_a'],
    remoteMcpServersConfig: [{ uuid: 'x' }],
    enabledMcpTools: { 'x:tool': true },
    remoteControlAutoEligible: true,
    scheduledTaskId: 'task',
    scheduledRunContinued: true,
    isArchived: false,
    model: 'claude-opus-5-5',
  });
  const source = record(paths, A, rec, NOW - 30 * MIN);
  transcript(paths, rec.cliSessionId);

  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account]), [['create', B.account]]);
  assert.deepEqual(applySync(paths, plan, new Date(NOW)), { created: 1, updated: 0, quarantined: 0, detached: 0, attached: 0, raced: 0 });

  const copy = join(dir(paths, B), `${rec.sessionId}.json`);
  assert.deepEqual(read(copy), { sessionId: rec.sessionId, cliSessionId: rec.cliSessionId, title: 'Session 1', cwd: '/Users/me/web', isArchived: false, model: 'claude-opus-5-5' });
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.equal(statSync(copy).mtimeMs, statSync(source).mtimeMs);
  assert.deepEqual(readdirSync(dir(paths, B)), [`${rec.sessionId}.json`]);
  // Nothing left to do on the next run.
  assert.deepEqual(planFor(paths, NOW + MIN).actions, []);
});

test('only adds to the folder Claude has loaded, never rewrites it', () => {
  const { paths } = fixture();
  folder(paths, A);
  folder(paths, B);
  log(paths, [[NOW - 120 * MIN, A], [NOW - 60 * MIN, B]]);
  const one = session(1);
  const two = session(2);
  record(paths, A, { ...one, title: 'Renamed in A' }, NOW - 20 * MIN);
  const loaded = record(paths, B, one, NOW - 90 * MIN);
  record(paths, A, two, NOW - 30 * MIN);
  transcript(paths, one.cliSessionId);
  transcript(paths, two.cliSessionId);

  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account, a.sessionId]), [['create', B.account, two.sessionId]]);
  applySync(paths, plan, new Date(NOW));
  assert.equal(read(loaded).title, 'Session 1');
});

test('brings an older copy up to date and keeps that account\'s own fields', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  record(paths, A, { ...rec, title: 'New title', isArchived: true, bridgeSessionIds: ['cse_a'] }, NOW - 15 * MIN);
  const older = record(paths, B, { ...rec, isArchived: false, bridgeSessionIds: ['cse_b'] }, NOW - 50 * MIN);
  transcript(paths, rec.cliSessionId);

  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => a.kind), ['update']);
  applySync(paths, plan, new Date(NOW));
  assert.deepEqual(read(older), { ...rec, title: 'New title', isArchived: true, bridgeSessionIds: ['cse_b'] });
});

test('leaves a copy alone while its own account saved it in the last ten minutes', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  record(paths, A, { ...rec, title: 'Newer' }, NOW - 2 * MIN);
  record(paths, B, rec, NOW - 5 * MIN);
  transcript(paths, rec.cliSessionId);
  assert.deepEqual(planFor(paths, NOW).actions, []);
});

test('skips sessions it cannot or should not copy', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  record(paths, A, session(1, { cliSessionId: undefined }), NOW - 30 * MIN);
  record(paths, A, session(2), NOW - 30 * MIN);
  const worktree = session(4, { worktreePath: '/nowhere/.claude/worktrees/gone' });
  record(paths, A, worktree, NOW - 30 * MIN);
  transcript(paths, worktree.cliSessionId);
  const remote = session(5, { sshConfig: { host: 'box' } });
  record(paths, A, remote, NOW - 30 * MIN);
  transcript(paths, remote.cliSessionId);

  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.skipped.map((s) => [s.title, s.reason]).sort(), [
    ['Session 1', 'no transcript id'],
    ['Session 2', 'transcript missing'],
    ['Session 4', 'worktree no longer exists'],
    ['Session 5', 'not a local session'],
  ]);
});

test('a scheduled run that failed or has not finished stays in its own account, in both passes', () => {
  for (const extra of [{}, { error: "You've hit your weekly limit" }, { completedTurns: 1, error: 'API error' }, { completedTurns: 0 }]) {
    const { paths } = fixture();
    twoAccounts(paths);
    const run = session(1, { scheduledTaskId: 'task', isArchived: false, ...extra });
    record(paths, A, run, NOW - 30 * MIN);
    transcript(paths, run.cliSessionId);
    for (const plan of [planFor(paths, NOW), planCreates(paths, NOW)]) {
      assert.deepEqual(plan.actions, []);
      assert.deepEqual(plan.skipped, [{ sessionId: run.sessionId, title: run.title, reason: 'scheduled run failed or not finished' }]);
    }
  }
});

test('a scheduled run is copied once it finishes a turn or someone carries it on, also when it was judged before', () => {
  for (const extra of [{ completedTurns: 1 }, { scheduledRunContinued: true, error: 'limit' }]) {
    const { paths } = fixture();
    twoAccounts(paths);
    const run = session(1, { scheduledTaskId: 'task' });
    record(paths, A, run, NOW - 30 * MIN);
    transcript(paths, run.cliSessionId);
    const judged: JudgedRecords = new Map();
    assert.deepEqual(planCreates(paths, NOW, undefined, judged).actions, []);
    // Judged from memory: the file is not opened again, and the answer is the same.
    const again = planCreates(paths, NOW, undefined, judged);
    assert.deepEqual([again.actions.length, again.scan.read], [0, 0]);
    record(paths, A, { ...run, ...extra }, NOW - 20 * MIN);
    const created = (plan: { actions: Array<{ kind: string; folder: Pair }> }) => plan.actions.map((a) => [a.kind, a.folder.account]);
    assert.deepEqual(created(planCreates(paths, NOW, undefined, judged)), [['create', B.account]]);
    assert.deepEqual(created(planFor(paths, NOW)), [['create', B.account]]);
  }
});

test('archiving a scheduled run still reaches the copies an earlier version made', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const run = session(1);
  record(paths, A, { ...run, scheduledTaskId: 'task', isArchived: true }, NOW - 15 * MIN);
  const older = record(paths, B, { ...run, isArchived: false }, NOW - 50 * MIN);
  transcript(paths, run.cliSessionId);
  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => a.kind), ['update']);
  assert.deepEqual(plan.skipped, []);
  applySync(paths, plan, new Date(NOW));
  assert.deepEqual(read(older), { ...run, isArchived: true });
});

test('a busy session missing from another folder is created there; one that exists there is left alone', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const fresh = session(1);
  const shared = session(2);
  record(paths, A, fresh, NOW - 30 * MIN);
  record(paths, A, shared, NOW - 30 * MIN);
  record(paths, B, shared, NOW - 30 * MIN);
  transcript(paths, fresh.cliSessionId, NOW - 10_000);
  transcript(paths, shared.cliSessionId, NOW - 10_000);
  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account, a.title]), [['create', B.account, 'Session 1']]);
  assert.deepEqual(plan.skipped, []);
});

/** A session Claude runs on a host over SSH: its transcript and worktree are on the host, none on this Mac. */
const sshSession = (n: number, extra: Record<string, unknown> = {}) => {
  const rec = session(n, { cwd: '/home/dev/repo/.claude/worktrees/wt', worktreePath: '/home/dev/repo/.claude/worktrees/wt' });
  return {
    ...rec,
    sshConfig: { sshHost: 'build-box' },
    sshRemoteTranscriptPath: `/home/dev/.claude/projects/-home-dev-repo/${rec.cliSessionId}.jsonl`,
    sshRemoteProcessId: 'proc-a',
    sshReattach: { v: 1, processId: 'proc-a' },
    ...extra,
  };
};

test('SSH sessions are copied only with sshSessions on: transcript path kept, the process link left behind', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = sshSession(1);
  record(paths, A, rec, NOW - 30 * MIN);
  record(paths, A, sshSession(2, { sshRemoteTranscriptPath: undefined }), NOW - 30 * MIN);

  const off = planFor(paths, NOW);
  assert.deepEqual(off.actions, []);
  assert.deepEqual(off.skipped.map((s) => s.reason), ['transcript missing', 'transcript missing']);

  const plan = planFor(paths, NOW, { ssh: true });
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account, a.title]), [['create', B.account, 'Session 1']]);
  assert.deepEqual(plan.skipped.map((s) => [s.title, s.reason]), [['Session 2', 'host transcript path missing']]);
  applySync(paths, plan, new Date(NOW));
  const { sshRemoteProcessId: _, sshReattach: __, ...portableRec } = rec;
  assert.deepEqual(read(join(dir(paths, B), `${rec.sessionId}.json`)), portableRec);
  assert.deepEqual(planFor(paths, NOW + MIN, { ssh: true }).actions, []);
});

test('an older copy of an SSH session keeps its own account\'s process link', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = sshSession(1);
  record(paths, A, { ...rec, title: 'New title', sshRemoteProcessId: 'proc-a' }, NOW - 15 * MIN);
  const older = record(paths, B, { ...rec, sshRemoteProcessId: 'proc-b', sshReattach: { v: 1, processId: 'proc-b' } }, NOW - 50 * MIN);

  const plan = planFor(paths, NOW, { ssh: true });
  assert.deepEqual(plan.actions.map((a) => a.kind), ['update']);
  applySync(paths, plan, new Date(NOW));
  assert.deepEqual(read(older), { ...rec, title: 'New title', sshRemoteProcessId: 'proc-b', sshReattach: { v: 1, processId: 'proc-b' } });
});

test('sshSessions is read from options.json and survives baton desktop flat', () => {
  const { paths } = fixture();
  mkdirSync(paths.work, { recursive: true });
  writeFileSync(paths.options, JSON.stringify({ sshSessions: true }));
  assert.equal(readOptions(paths).ssh, true);
  writeOptions(paths, { flatSidebar: true });
  assert.deepEqual(read(paths.options), { sshSessions: true, flatSidebar: true });
  assert.equal(readOptions(paths).ssh, true);
});

test('a session deleted in one account is hidden in the others, and the copy is kept in quarantine', () => {
  const { paths, home } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  const copy = record(paths, B, rec, NOW - 50 * MIN);
  transcript(paths, rec.cliSessionId);
  const deletedAt = NOW - 20 * MIN;
  // Claude names tombstones after the record stem (no local_ prefix) and the transcript id.
  writeFileSync(join(dir(paths, A), `deleted_${stem(rec)}`), String(deletedAt));

  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account]), [['quarantine', B.account]]);
  assert.deepEqual(applySync(paths, plan, new Date(NOW)), { created: 0, updated: 0, quarantined: 1, detached: 0, attached: 0, raced: 0 });
  assert.equal(existsSync(copy), false);
  assert.equal(readFileSync(join(dir(paths, B), `deleted_${stem(rec)}`), 'utf8'), String(deletedAt));
  assert.equal(readFileSync(join(dir(paths, B), `deleted_${rec.cliSessionId}`), 'utf8'), String(deletedAt));
  const kept = join(home, 'desktop-sync', 'quarantine', new Date(NOW).toISOString().replace(/[:.]/g, '-'), B.account, B.org, `${rec.sessionId}.json`);
  assert.deepEqual(read(kept), rec);
});

test('a session reopened after a deletion is copied again', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  record(paths, A, rec, NOW - 20 * MIN);
  transcript(paths, rec.cliSessionId);
  writeFileSync(join(dir(paths, B), `deleted_${stem(rec)}`), String(NOW - 40 * MIN));
  assert.deepEqual(planFor(paths, NOW).actions.map((a) => [a.kind, a.folder.account]), [['create', B.account]]);
});

test('a deletion known only by its transcript id hides the session too', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  record(paths, B, rec, NOW - 50 * MIN);
  transcript(paths, rec.cliSessionId);
  writeFileSync(join(dir(paths, A), `deleted_${rec.cliSessionId}`), String(NOW - 20 * MIN));
  assert.deepEqual(planFor(paths, NOW).actions.map((a) => a.kind), ['quarantine']);
});

test('without a log saying which account is loaded, it only adds files', () => {
  const { paths } = fixture();
  folder(paths, A);
  const rec = session(1);
  const two = session(2);
  record(paths, A, { ...rec, title: 'Newer' }, NOW - 15 * MIN);
  record(paths, B, rec, NOW - 50 * MIN);
  record(paths, A, two, NOW - 30 * MIN);
  transcript(paths, rec.cliSessionId);
  transcript(paths, two.cliSessionId);
  const plan = planFor(paths, NOW);
  assert.equal(plan.layout.active, null);
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account, a.sessionId]), [['create', B.account, two.sessionId]]);
});

test('ignores a folder Claude only passed through during a switch, and empty folders it never loaded', () => {
  const { paths } = fixture();
  folder(paths, A);
  folder(paths, B);
  folder(paths, C);
  folder(paths, { account: B.account, org: A.org });
  log(paths, [[NOW - 60 * MIN, { account: B.account, org: A.org }], [NOW - 60 * MIN + 1000, A]]);
  record(paths, B, session(1), NOW - 30 * MIN);
  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.layout.folders.map((f) => f.account).sort(), [A.account, B.account]);
  assert.equal(plan.layout.active?.account, A.account);
});

test('does nothing while Claude is switching accounts', () => {
  const { paths } = fixture();
  folder(paths, A);
  folder(paths, B);
  log(paths, [[NOW - 60 * MIN, B], [NOW - 3000, A]]);
  const rec = session(1);
  record(paths, B, rec, NOW - 30 * MIN);
  transcript(paths, rec.cliSessionId);
  const plan = planFor(paths, NOW);
  assert.equal(plan.layout.settling, true);
  assert.deepEqual(plan.actions, []);
});

test('never follows a symlinked account folder', () => {
  const { paths, root } = fixture();
  twoAccounts(paths);
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(join(paths.store, C.account));
  symlinkSync(elsewhere, join(paths.store, C.account, C.org));
  const rec = session(1);
  record(paths, A, rec, NOW - 30 * MIN);
  transcript(paths, rec.cliSessionId);
  writeFileSync(join(elsewhere, `${session(2).sessionId}.json`), JSON.stringify(session(2)));
  const plan = planFor(paths, NOW);
  assert.deepEqual(plan.layout.folders.map((f) => f.account).sort(), [A.account, B.account]);
  applySync(paths, plan, new Date(NOW));
  assert.deepEqual(readdirSync(elsewhere), [`${session(2).sessionId}.json`]);
});

test('keeps Claude\'s version when it rewrites a record between planning and writing', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  record(paths, A, { ...rec, title: 'From A' }, NOW - 15 * MIN);
  const target = record(paths, B, rec, NOW - 50 * MIN);
  transcript(paths, rec.cliSessionId);
  const plan = planFor(paths, NOW);
  writeFileSync(target, JSON.stringify({ ...rec, title: 'Claude wrote this' }));
  assert.deepEqual(applySync(paths, plan, new Date(NOW)), { created: 0, updated: 0, quarantined: 0, detached: 0, attached: 0, raced: 1 });
  assert.equal(read(target).title, 'Claude wrote this');
  assert.deepEqual(readdirSync(dir(paths, B)), [`${rec.sessionId}.json`]);
});

test('drops account-looking fields that a later Claude version might add', () => {
  assert.deepEqual(portable({ sessionId: 's', title: 't', cloudSyncId: 'x', newMcpThing: 1, ownerAccountUuid: 'u', originCwd: '/w', spawnSeed: {} }), {
    sessionId: 's',
    title: 't',
    originCwd: '/w',
    spawnSeed: {},
  });
});

test('flat sidebar: a child session is detached in place, keeping its time, in every folder, the loaded one included', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const parent = session(1);
  const child = session(2, { spawnedFrom: { sessionId: parent.sessionId, taskId: 't', title: 'Session 1' } });
  const fork = session(3, { forkedFromSessionId: parent.sessionId });
  for (const rec of [parent, child, fork]) {
    record(paths, A, rec, NOW - 30 * MIN);
    record(paths, B, rec, NOW - 30 * MIN);
    transcript(paths, rec.cliSessionId);
  }
  const plan = planFor(paths, NOW, { flat: true });
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account, a.title]).sort(), [
    ['detach', A.account, 'Session 2'],
    ['detach', A.account, 'Session 3'],
    ['detach', B.account, 'Session 2'],
    ['detach', B.account, 'Session 3'],
  ]);
  assert.deepEqual(applySync(paths, plan, new Date(NOW)), { created: 0, updated: 0, quarantined: 0, detached: 4, attached: 0, raced: 0 });
  const file = join(dir(paths, B), `${child.sessionId}.json`);
  assert.deepEqual(read(file), { ...child, lineageDetached: true });
  assert.equal(statSync(file).mtimeMs, NOW - 30 * MIN);
  assert.equal(read(join(dir(paths, A), `${child.sessionId}.json`)).lineageDetached, true, 'the loaded folder gets the flag too, for the next restart');
  assert.equal(read(join(dir(paths, B), `${parent.sessionId}.json`)).lineageDetached, undefined, 'a session without a parent is untouched');
  assert.deepEqual(JSON.parse(readFileSync(paths.detached, 'utf8')), { sessions: [child.sessionId, fork.sessionId].sort() });
  assert.deepEqual(planFor(paths, NOW + MIN, { flat: true }).actions, []);
});

test('flat sidebar: recent saves and busy sessions wait, in the loaded folder as everywhere', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const child = session(1, { spawnedFrom: { sessionId: 'local_parent' } });
  const recent = session(2, { spawnedFrom: { sessionId: 'local_parent' } });
  const busy = session(3, { spawnedFrom: { sessionId: 'local_parent' } });
  record(paths, A, child, NOW - 30 * MIN);
  record(paths, A, recent, NOW - 2 * MIN);
  record(paths, A, busy, NOW - 30 * MIN);
  transcript(paths, child.cliSessionId);
  transcript(paths, recent.cliSessionId);
  transcript(paths, busy.cliSessionId, NOW - 10_000);
  for (const running of [true, false]) {
    const plan = planFor(paths, NOW, { flat: true, running });
    assert.deepEqual(plan.actions.filter((a) => a.kind === 'detach').map((a) => [a.folder.account, a.title]), [[A.account, 'Session 1']]);
  }
});

test('flat sidebar: copies made for another account arrive detached', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const child = session(1, { spawnedFrom: { sessionId: 'local_parent' } });
  record(paths, A, child, NOW - 30 * MIN);
  transcript(paths, child.cliSessionId);
  const plan = planFor(paths, NOW, { flat: true });
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account]), [['create', B.account], ['detach', A.account]]);
  applySync(paths, plan, new Date(NOW));
  assert.equal(read(join(dir(paths, B), `${child.sessionId}.json`)).lineageDetached, true);
  assert.deepEqual(JSON.parse(readFileSync(paths.detached, 'utf8')), { sessions: [child.sessionId] });
});

test('turning flat off re-attaches only what batonpass detached, and keeps remembering it', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const ours = session(1, { spawnedFrom: { sessionId: 'local_parent' }, lineageDetached: true });
  const claudes = session(2, { spawnedFrom: { sessionId: 'local_gone' }, lineageDetached: true });
  for (const rec of [ours, claudes]) {
    record(paths, A, rec, NOW - 30 * MIN);
    record(paths, B, rec, NOW - 30 * MIN);
    transcript(paths, rec.cliSessionId);
  }
  mkdirSync(paths.work, { recursive: true });
  writeFileSync(paths.detached, JSON.stringify({ sessions: [ours.sessionId] }));
  // A was saved a moment ago: it waits.
  utimesSync(join(dir(paths, A), `${ours.sessionId}.json`), new Date(NOW - MIN), new Date(NOW - MIN));
  const first = planFor(paths, NOW, { detached: new Set([ours.sessionId]) });
  // A is now the newest copy, so B is brought up to date from it, without the flag.
  assert.deepEqual(first.actions.map((a) => [a.kind, a.folder.account, a.title]), [['update', B.account, 'Session 1']]);
  assert.deepEqual(first.reattached, []);
  applySync(paths, first, new Date(NOW));
  assert.equal(read(join(dir(paths, B), `${ours.sessionId}.json`)).lineageDetached, undefined);
  assert.equal(read(join(dir(paths, B), `${claudes.sessionId}.json`)).lineageDetached, true, "Claude's own detach is kept");
  const later = planFor(paths, NOW + 20 * MIN, { detached: new Set([ours.sessionId]) });
  assert.deepEqual(later.actions.map((a) => [a.kind, a.folder.account]), [['attach', A.account]]);
  assert.deepEqual(later.reattached, [], 'Claude may still write the flat flag back from memory');
  applySync(paths, later, new Date(NOW + 20 * MIN));
  assert.equal(read(join(dir(paths, A), `${ours.sessionId}.json`)).lineageDetached, undefined);
  assert.deepEqual(JSON.parse(readFileSync(paths.detached, 'utf8')), { sessions: [ours.sessionId] });
});

test('after flat off, a session Claude writes back detached from memory is re-attached everywhere', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const child = session(1, { spawnedFrom: { sessionId: 'local_parent' } });
  record(paths, A, child, NOW - 60 * MIN);
  record(paths, B, child, NOW - 60 * MIN);
  transcript(paths, child.cliSessionId);
  // Claude, which loaded A while flat was on, saves the session again with the old flag.
  record(paths, A, { ...child, title: 'Session 1, renamed', lineageDetached: true }, NOW - 20 * MIN);
  const detached = new Set([child.sessionId]);
  const plan = planFor(paths, NOW, { detached });
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.folder.account]).sort(), [['attach', A.account], ['update', B.account]]);
  applySync(paths, plan, new Date(NOW));
  for (const folder of [A, B]) {
    const rec = read(join(dir(paths, folder), `${child.sessionId}.json`));
    assert.equal(rec.lineageDetached, undefined);
    assert.equal(rec.title, 'Session 1, renamed');
  }
  assert.equal(statSync(join(dir(paths, A), `${child.sessionId}.json`)).mtimeMs, NOW - 20 * MIN, 'keeps the file time');
});

test('after flat off, a session Claude detached itself stays detached and is forgotten', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const byUser = session(1, { spawnedFrom: { sessionId: 'local_parent' }, lineageDetached: true, lineageDetachedBy: 'user' });
  const orphan = session(2, { spawnedFrom: { sessionId: 'local_new', deletedParent: { sessionId: 'local_old' } }, lineageDetached: true });
  for (const rec of [byUser, orphan]) {
    record(paths, A, rec, NOW - 30 * MIN);
    record(paths, B, rec, NOW - 30 * MIN);
    transcript(paths, rec.cliSessionId);
  }
  mkdirSync(paths.work, { recursive: true });
  writeFileSync(paths.detached, JSON.stringify({ sessions: [byUser.sessionId, orphan.sessionId] }));
  const plan = planFor(paths, NOW, { detached: new Set([byUser.sessionId, orphan.sessionId]) });
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.reattached.sort(), [byUser.sessionId, orphan.sessionId].sort());
  applySync(paths, plan, new Date(NOW));
  assert.deepEqual(JSON.parse(readFileSync(paths.detached, 'utf8')), { sessions: [] });
});

test('state Claude 2.37 keeps per session stays with its account', () => {
  assert.deepEqual(portable({ sessionId: 's', pendingSystemReminder: 'x', interruptedAwaitingPerson: null, lastTurnCutShort: true, seenCommentIds: {}, chromeTabGroupId: 1 }), {
    sessionId: 's',
    seenCommentIds: {},
    chromeTabGroupId: 1,
  });
});

test('baton desktop flat on|off records the choice and applies it', { skip: process.platform !== 'darwin' }, async () => {
  const { root, home, paths } = fixture();
  twoAccounts(paths);
  const io = captureIO({ env: { HOME: root, BATON_HOME: home } });
  assert.equal(await main(['desktop', 'flat'], io), 0);
  assert.match(io.stdout.join(''), /Flat sidebar: off/);
  assert.equal(await main(['desktop', 'flat', 'on'], io), 0);
  assert.deepEqual(JSON.parse(readFileSync(paths.options, 'utf8')), { flatSidebar: true });
  assert.match(io.stdout.join(''), /Flat sidebar is on/);
  assert.equal(await main(['desktop', 'flat', 'sideways'], io), 2);
  assert.equal(await main(['desktop', 'flat', 'off'], io), 0);
  assert.deepEqual(JSON.parse(readFileSync(paths.options, 'utf8')), { flatSidebar: false });
});

test('the LaunchAgent runs the launcher every minute with this batonpass home', { skip: process.platform !== 'darwin' }, () => {
  const { root } = fixture();
  const file = join(root, 'agent.plist');
  writeFileSync(file, agentPlist('/Users/me/.baton/bin/baton', '/Users/me/.baton', '/Users/me/.baton/logs/desktop-sync.err'));
  execFileSync('plutil', ['-lint', '-s', file]);
  const agent = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })) as Record<string, unknown>;
  assert.equal(agent.Label, AGENT_LABEL);
  assert.deepEqual(agent.ProgramArguments, ['/Users/me/.baton/bin/baton', 'desktop', 'sync', '--quiet']);
  assert.equal(agent.StartInterval, 60);
  assert.deepEqual(agent.EnvironmentVariables, { BATON_HOME: '/Users/me/.baton' });
});

test('baton desktop enable backs up, syncs once and loads the agent, reloads it when run again; disable unloads it', { skip: process.platform !== 'darwin' }, async () => {
  const { root, home, paths } = fixture();
  const now = Date.now();
  folder(paths, A);
  folder(paths, B);
  log(paths, [[now - 120 * MIN, B], [now - 60 * MIN, A]]);
  const rec = session(1);
  record(paths, A, rec, now - 30 * MIN);
  transcript(paths, rec.cliSessionId, now - 60 * MIN);
  mkdirSync(join(home, 'bin'), { recursive: true });
  writeFileSync(join(home, 'bin', 'baton'), '#!/bin/sh\n');
  const calls: string[][] = [];
  const io = captureIO({ env: { HOME: root, BATON_HOME: home }, spawn: async (cmd, args) => (calls.push([cmd, ...args]), 0) });

  assert.equal(await main(['desktop', 'enable'], io), 0, io.stderr.join(''));
  assert.ok(existsSync(paths.agent));
  assert.ok(existsSync(join(dir(paths, B), `${rec.sessionId}.json`)));
  assert.equal(readdirSync(join(home, 'desktop-sync', 'backups')).length, 1);
  // A first enable has nothing to unload, so launchctl is not asked to (it would print an error).
  assert.deepEqual(calls, [['launchctl', 'bootstrap', `gui/${process.getuid!()}`, paths.agent], ['launchctl', 'bootstrap', `gui/${process.getuid!()}`, paths.watchAgent]]);
  assert.ok(existsSync(paths.watchAgent));
  assert.match(io.stdout.join(''), /First sync: copied 1/);

  assert.equal(await main(['desktop', 'enable'], io), 0);
  assert.deepEqual(calls.slice(2), [
    ['launchctl', 'bootout', `gui/${process.getuid!()}/${AGENT_LABEL}`],
    ['launchctl', 'bootstrap', `gui/${process.getuid!()}`, paths.agent],
    ['launchctl', 'bootout', `gui/${process.getuid!()}/${WATCH_LABEL}`],
    ['launchctl', 'bootstrap', `gui/${process.getuid!()}`, paths.watchAgent],
  ]);

  assert.equal(await main(['desktop', 'disable'], io), 0);
  assert.equal(existsSync(paths.agent), false);
  assert.equal(existsSync(paths.watchAgent), false);
  assert.deepEqual(calls.slice(-2), [['launchctl', 'bootout', `gui/${process.getuid!()}/${AGENT_LABEL}`], ['launchctl', 'bootout', `gui/${process.getuid!()}/${WATCH_LABEL}`]]);
});

test('reads only the log lines Claude added since the last run, across a log rotation', () => {
  const { paths } = fixture();
  const [old, current] = paths.logs as [string, string];
  const line = (at: number, p: Pair) => `${stamp(at)} [info] [LocalSessionManager] Initialization succeeded — accountId=${p.account}, orgId=${p.org}, existingSessions=0\n`;
  const pairs = (inits: Array<{ account: string }>) => inits.map((i) => i.account.slice(0, 1)).join('');
  mkdirSync(join(current, '..'), { recursive: true });
  writeFileSync(current, `${stamp(NOW - 90 * MIN)} [info] début ✓\n${line(NOW - 60 * MIN, A)}`);
  assert.equal(pairs(readInits(paths.logs, paths.logMarks)), 'a');

  // A load half written is reported but read again next time; the earlier lines are not read again.
  appendFileSync(current, line(NOW - 40 * MIN, B).slice(0, -1));
  assert.equal(pairs(readInits(paths.logs, paths.logMarks)), 'ab');
  appendFileSync(current, `\n${line(NOW - 30 * MIN, C)}`);
  assert.equal(pairs(readInits(paths.logs, paths.logMarks)), 'abc');

  // Claude rotates main.log to main1.log and starts a new one.
  renameSync(current, old);
  writeFileSync(current, line(NOW - 10 * MIN, A));
  assert.equal(pairs(readInits(paths.logs, paths.logMarks)), 'abca');
  assert.equal(pairs(readInits(paths.logs)), 'abca', 'the same loads as a full read');

  // A log rewritten in place is read again in full.
  writeFileSync(old, `${stamp(NOW - 90 * MIN)} [info] début ✓\n${line(NOW - 50 * MIN, C)}${line(NOW - 45 * MIN, C)}${line(NOW - 30 * MIN, C)}`);
  assert.equal(pairs(readInits(paths.logs, paths.logMarks)), 'ccca');
});

test('a command run by hand waits for the background sync instead of giving up', { skip: process.platform !== 'darwin' }, async () => {
  const { root, home } = fixture();
  const lock = tryLock(join(home, 'locks', 'desktop-sync.lock'))!;
  setTimeout(() => lock.release(), 700);
  const io = captureIO({ env: { HOME: root, BATON_HOME: home } });
  assert.equal(await main(['desktop', 'purge'], io), 0);
  assert.match(io.stdout.join(''), /Waiting for the background sync to finish…\nNo deleted session/);

  const held = tryLock(join(home, 'locks', 'desktop-sync.lock'))!;
  const quiet = captureIO({ env: { HOME: root, BATON_HOME: home } });
  assert.equal(await main(['desktop', 'sync', '--quiet'], quiet), 0, 'the background job does not wait');
  assert.deepEqual(quiet.stdout, []);
  held.release();
});


// ---- creates-only pass and watcher ----

const createsFor = (paths: DesktopPaths, now: number, options: Partial<SyncOptions> = {}) =>
  planCreates(paths, now, { flat: false, detached: new Set(), running: true, ...options });

test('creates-only: a new record in one folder is created in all the others, a busy one too, and nothing else is touched', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  folder(paths, C);
  log(paths, [[NOW - 180 * MIN, C], [NOW - 120 * MIN, B], [NOW - 60 * MIN, A]]);
  const fresh = session(1);
  const busy = session(2);
  record(paths, A, fresh, NOW - 30 * MIN);
  record(paths, B, busy, NOW - 30 * MIN);
  transcript(paths, fresh.cliSessionId);
  transcript(paths, busy.cliSessionId, NOW - 5_000);
  // An older copy of a session that also differs between accounts: the full pass would update it, this one must not.
  const stale = session(3);
  record(paths, A, { ...stale, title: 'new title' }, NOW - 30 * MIN);
  record(paths, B, stale, NOW - 90 * MIN);
  record(paths, C, stale, NOW - 90 * MIN);
  transcript(paths, stale.cliSessionId);

  const plan = createsFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => [a.kind, a.title, a.folder.account]).sort(), [
    ['create', 'Session 1', B.account], ['create', 'Session 1', C.account],
    ['create', 'Session 2', A.account], ['create', 'Session 2', C.account],
  ]);
  assert.deepEqual(applySync(paths, plan, new Date(NOW)), { created: 4, updated: 0, quarantined: 0, detached: 0, attached: 0, raced: 0 });
  for (const p of [A, B, C]) assert.ok(existsSync(join(dir(paths, p), `${fresh.sessionId}.json`)));
  assert.equal(read(join(dir(paths, B), `${stale.sessionId}.json`)).title, 'Session 3');
  assert.deepEqual(createsFor(paths, NOW).actions, []);
});

test('creates-only never opens a record that exists in every folder', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  for (let n = 1; n <= 5; n++) {
    const rec = session(n);
    record(paths, A, rec, NOW - 30 * MIN);
    record(paths, B, rec, NOW - 30 * MIN);
    transcript(paths, rec.cliSessionId);
  }
  const fresh = session(6);
  record(paths, A, fresh, NOW - MIN);
  transcript(paths, fresh.cliSessionId);
  const plan = createsFor(paths, NOW);
  assert.equal(plan.scan.names, 11);
  assert.equal(plan.scan.read, 1);
  assert.equal(plan.actions.length, 1);
  record(paths, B, fresh, NOW - MIN);
  assert.deepEqual([createsFor(paths, NOW).scan.read, createsFor(paths, NOW).actions.length], [0, 0]);
});

test('creates-only opens one copy of a session it cannot copy, and not again until that record changes', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  folder(paths, C);
  const D: Pair = { account: 'dddddddd-0000-4000-8000-000000000004', org: 'dddddddd-0000-4000-8000-0000000000d4' };
  folder(paths, D);
  log(paths, [[NOW - 180 * MIN, D], [NOW - 150 * MIN, C], [NOW - 120 * MIN, B], [NOW - 60 * MIN, A]]);
  const snapshot = 'x'.repeat(5_000);
  const lost = session(1, { promptAppendSnapshot: snapshot });
  const gone = session(2, { worktreePath: '/no/such/worktree' });
  transcript(paths, gone.cliSessionId);
  // Three accounts have them, the fourth does not, so every pass has to judge them.
  for (const rec of [lost, gone]) for (const p of [A, B, C]) record(paths, p, rec, NOW - 30 * MIN);
  const judged: JudgedRecords = new Map();
  const pass = () => planCreates(paths, NOW, { flat: false, detached: new Set(), running: true }, judged);

  const first = pass();
  assert.equal(first.scan.read, 2, 'one copy each, not three');
  assert.deepEqual(first.skipped.map((s) => s.reason).sort(), ['transcript missing', 'worktree no longer exists']);
  assert.ok(JSON.stringify([...judged.values()]).length < 2_000, 'the large fields are not kept');
  const second = pass();
  assert.equal(second.scan.read, 0);
  assert.deepEqual(second.skipped, first.skipped);
  assert.equal(second.sessions, 2);

  // Saved again: read again, and the newest copy decides.
  record(paths, B, { ...lost, title: 'renamed' }, NOW - 10 * MIN);
  const third = pass();
  assert.equal(third.scan.read, 1);
  assert.ok(third.skipped.some((s) => s.title === 'renamed'));

  // Its transcript is back although no record changed: created from the whole record, not from what was kept.
  transcript(paths, lost.cliSessionId);
  const fourth = pass();
  assert.deepEqual(fourth.actions.map((a) => [a.kind, a.title, a.folder.account]), [['create', 'renamed', D.account]]);
  applySync(paths, fourth, new Date(NOW));
  assert.equal(read(join(dir(paths, D), `${lost.sessionId}.json`)).promptAppendSnapshot, snapshot);
  assert.deepEqual(pass().actions, []);
  assert.equal(judged.size, 1, 'a session that is everywhere is forgotten');
});

test('creates-only never recreates a session deleted under a transcript id only an older copy names', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  folder(paths, C);
  log(paths, [[NOW - 180 * MIN, C], [NOW - 120 * MIN, B], [NOW - 60 * MIN, A]]);
  const rec = session(1);
  const before = '22222222-0000-4000-8000-000000000000';
  record(paths, A, rec, NOW - 30 * MIN);
  record(paths, B, { ...rec, cliSessionId: before }, NOW - 40 * MIN);
  transcript(paths, rec.cliSessionId);
  assert.equal(createsFor(paths, NOW).actions.length, 1);
  writeFileSync(join(dir(paths, C), `deleted_${before}`), String(NOW - 10 * MIN));
  assert.deepEqual(createsFor(paths, NOW).actions, []);
});

test('creates-only never recreates a deleted session, by record stem or transcript id, in any account', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const byStem = session(1);
  const byCli = session(2);
  const revived = session(3);
  for (const rec of [byStem, byCli, revived]) {
    record(paths, A, rec, NOW - 30 * MIN);
    transcript(paths, rec.cliSessionId);
  }
  // Deleted in B only (the record is in A only): tombstones name the stem or the transcript id.
  writeFileSync(join(dir(paths, B), `deleted_${stem(byStem)}`), String(NOW - 10 * MIN));
  writeFileSync(join(dir(paths, B), `deleted_${byCli.cliSessionId}`), String(NOW - 10 * MIN));
  // Saved after it was deleted: a revived session is copied again, as in the full pass.
  writeFileSync(join(dir(paths, B), `deleted_${stem(revived)}`), String(NOW - 40 * MIN));
  const plan = createsFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => a.title), ['Session 3']);
  // The tombstone in the account that holds the record counts too.
  writeFileSync(join(dir(paths, A), `deleted_${stem(revived)}`), String(NOW));
  assert.deepEqual(createsFor(paths, NOW).actions, []);
  // The full pass agrees: it hides them, it does not create them.
  assert.equal(planFor(paths, NOW + 20 * MIN).actions.some((a) => a.kind === 'create'), false);
});

test('creates-only skips what the full pass would not copy, and does not wait for a sign-in to settle', () => {
  const { paths } = fixture();
  folder(paths, A);
  folder(paths, B);
  // A was loaded 2 seconds ago: the full pass waits, creating does not need to.
  log(paths, [[NOW - 120 * MIN, B], [NOW - 2_000, A]]);
  const noTranscript = session(1);
  const gone = session(2, { worktreePath: '/no/such/worktree' });
  const ok = session(3);
  for (const rec of [noTranscript, gone, ok]) record(paths, A, rec, NOW - 30 * MIN);
  transcript(paths, gone.cliSessionId);
  transcript(paths, ok.cliSessionId);
  assert.equal(planFor(paths, NOW).layout.settling, true);
  const plan = createsFor(paths, NOW);
  assert.deepEqual(plan.actions.map((a) => a.title), ['Session 3']);
  assert.deepEqual(plan.skipped.map((s) => [s.title, s.reason]).sort(), [['Session 1', 'transcript missing'], ['Session 2', 'worktree no longer exists']]);
});

test('creates-only in flat mode records the sessions it un-nests, and a later full pass keeps them', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const child = session(1, { spawnedFrom: { sessionId: 'local_parent' } });
  record(paths, A, child, NOW - 30 * MIN);
  transcript(paths, child.cliSessionId);
  writeOptions(paths, { flatSidebar: true });
  const plan = createsFor(paths, NOW, { flat: true });
  assert.equal(plan.actions.length, 1);
  applySync(paths, plan, new Date(NOW));
  assert.equal(read(join(dir(paths, B), `${child.sessionId}.json`)).lineageDetached, true);
  assert.deepEqual(readOptions(paths).detached, new Set([child.sessionId]));
});

test('baton desktop sync --creates-only --dry-run writes nothing; without --dry-run it copies and logs', async () => {
  if (process.platform !== 'darwin') return;
  const { root, home, paths } = fixture();
  twoAccounts(paths);
  const rec = session(1);
  record(paths, A, rec, NOW - 30 * MIN);
  transcript(paths, rec.cliSessionId);
  const io = captureIO({ env: { HOME: root, BATON_HOME: home } });
  assert.equal(await main(['desktop', 'sync', '--creates-only', '--dry-run'], io), 0, io.stderr.join(''));
  assert.match(io.stdout.join(''), /Dry run, nothing written/);
  assert.equal(existsSync(join(dir(paths, B), `${rec.sessionId}.json`)), false);
  assert.equal(await main(['desktop', 'sync', '--creates-only'], io), 0);
  assert.ok(existsSync(join(dir(paths, B), `${rec.sessionId}.json`)));
  assert.match(readFileSync(join(home, 'logs', 'baton.log'), 'utf8'), /desktop-sync \{"created":1.*"via":"creates-only"\}/);
});

test('a held creates lock makes runCreates report busy instead of writing', () => {
  const { home, paths } = fixture();
  twoAccounts(paths);
  const lock = tryLock(join(home, 'locks', 'desktop-create.lock'))!;
  assert.equal(runCreates(paths, home, new Date()).busy, true);
  lock.release();
  assert.equal(runCreates(paths, home, new Date()).busy, false);
});

test('the watcher creates a new record in the other folders within a second, and rescans', async () => {
  if (process.platform !== 'darwin') return;
  const { home, paths } = fixture();
  twoAccounts(paths);
  const watcher = startWatcher({ paths, home, rescanMs: 400 });
  try {
    await watcher.idle();
    const rec = session(1);
    transcript(paths, rec.cliSessionId);
    const started = Date.now();
    record(paths, A, rec, Date.now() - 30 * MIN);
    const target = join(dir(paths, B), `${rec.sessionId}.json`);
    while (!existsSync(target) && Date.now() - started < 1_500) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(existsSync(target), 'record was not created in time');
    assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
    // A record whose event is missed (written while events are ignored) is found by the rescan.
    const late = session(2);
    transcript(paths, late.cliSessionId);
    record(paths, A, late, Date.now() - 30 * MIN);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.ok(existsSync(join(dir(paths, B), `${late.sessionId}.json`)));
  } finally {
    watcher.stop();
  }
});

test('the watcher finds a new record within a second without any file event', async () => {
  const { home, paths } = fixture();
  twoAccounts(paths);
  let passes = 0;
  const watcher = startWatcher({ paths, home, rescanMs: 60_000, appPollMs: 0, events: false, onPass: () => passes++ });
  try {
    await watcher.idle();
    for (const id of [1, 2]) {
      const rec = session(id);
      transcript(paths, rec.cliSessionId);
      const started = Date.now();
      record(paths, A, rec, Date.now() - 30 * MIN);
      const target = join(dir(paths, B), `${rec.sessionId}.json`);
      while (!existsSync(target) && Date.now() - started < 2_000) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(existsSync(target), 'record was not created');
      assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
    }
    // One pass at the start and one for each new record: the copies it wrote start no pass of their own.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.equal(passes, 3);
  } finally {
    watcher.stop();
  }
});

test('the watcher is not held back by a steady stream of saves', async () => {
  const { home, paths } = fixture();
  twoAccounts(paths);
  const watcher = startWatcher({ paths, home, rescanMs: 60_000 });
  const noise = join(dir(paths, A), 'local_noise.json');
  const stream = setInterval(() => writeFileSync(noise, '{}'), 40);
  try {
    await watcher.idle();
    const rec = session(3);
    transcript(paths, rec.cliSessionId);
    const started = Date.now();
    record(paths, A, rec, Date.now() - 30 * MIN);
    const target = join(dir(paths, B), `${rec.sessionId}.json`);
    while (!existsSync(target) && Date.now() - started < 2_000) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(existsSync(target), 'record was not created while other records kept saving');
    assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
  } finally {
    clearInterval(stream);
    watcher.stop();
  }
});

test('the watcher does not list every folder again when Claude re-saves a record it already knows', async () => {
  const { home, paths } = fixture();
  twoAccounts(paths);
  const rec = session(7);
  transcript(paths, rec.cliSessionId);
  record(paths, A, rec, Date.now() - 30 * MIN);
  let passes = 0;
  const watcher = startWatcher({ paths, home, rescanMs: 60_000, appPollMs: 0, onPass: () => passes++ });
  try {
    await watcher.idle();
    assert.ok(existsSync(join(dir(paths, B), `${rec.sessionId}.json`)));
    const before = passes;
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(dir(paths, A), `${rec.sessionId}.json`), JSON.stringify({ ...rec, title: `saved ${i}` }));
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    await watcher.idle();
    assert.equal(passes, before, `${passes - before} passes for saves of a known record`);
    const fresh = session(8);
    transcript(paths, fresh.cliSessionId);
    record(paths, A, fresh, Date.now());
    const started = Date.now();
    const target = join(dir(paths, B), `${fresh.sessionId}.json`);
    while (!existsSync(target) && Date.now() - started < 2_000) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(existsSync(target), 'a new record was not copied');
  } finally {
    watcher.stop();
  }
});

test('an old record without a transcript is not counted as waiting just because Claude saved it again', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const now = Date.now();
  record(paths, A, session(9, { createdAt: now - 10 * MIN }), now - 1_000);
  assert.equal(createsFor(paths, now).scan.waiting, 0);
});

test('the watcher copies a new session as soon as its transcript appears, without another event', async () => {
  const { home, paths } = fixture();
  twoAccounts(paths);
  const watcher = startWatcher({ paths, home, rescanMs: 60_000 });
  try {
    await watcher.idle();
    const rec = session(4);
    const started = Date.now();
    record(paths, A, rec, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 400));
    // The transcript lands after the watcher's first look; nothing else changes in the session folders.
    transcript(paths, rec.cliSessionId, Date.now());
    const target = join(dir(paths, B), `${rec.sessionId}.json`);
    while (!existsSync(target) && Date.now() - started < 3_000) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(existsSync(target), 'record was not created after its transcript appeared');
    assert.ok(Date.now() - started < 1_600, `took ${Date.now() - started} ms`);
  } finally {
    watcher.stop();
  }
});

test('a creates pass counts fresh sessions still waiting for their transcript, not old ones', () => {
  const { paths } = fixture();
  twoAccounts(paths);
  const fresh = session(5);
  const old = session(6);
  const now = Date.now();
  record(paths, A, fresh, now - 5_000);
  record(paths, A, old, now - 10 * MIN);
  const plan = createsFor(paths, now);
  assert.equal(plan.scan.waiting, 1);
  assert.equal(plan.actions.length, 0);
});

test('the watcher survives a failing pass', async () => {
  const { home, paths } = fixture();
  twoAccounts(paths);
  const errors: unknown[] = [];
  let calls = 0;
  const watcher = startWatcher({ paths, home, rescanMs: 50, debounceMs: 10, now: () => { if (calls++ === 0) throw new Error('boom'); return new Date(); }, onError: (e) => errors.push(e) });
  await new Promise((resolve) => setTimeout(resolve, 300));
  watcher.stop();
  assert.equal(errors.length, 1);
  assert.ok(calls > 2, 'it kept running after the error');
});

test('the watch LaunchAgent stays alive, runs at normal priority, and has its own label', { skip: process.platform !== 'darwin' }, () => {
  const { root } = fixture();
  const file = join(root, 'watch.plist');
  writeFileSync(file, watchPlist('/Users/me/.baton/bin/baton', '/Users/me/.baton', '/Users/me/.baton/logs/desktop-watch.err'));
  execFileSync('plutil', ['-lint', '-s', file]);
  const agent = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })) as Record<string, unknown>;
  assert.equal(agent.Label, WATCH_LABEL);
  assert.deepEqual(agent.ProgramArguments, ['/Users/me/.baton/bin/baton', 'desktop', 'watch']);
  assert.equal(agent.KeepAlive, true);
  assert.equal(agent.RunAtLoad, true);
  assert.equal(agent.StartInterval, undefined);
  assert.equal(agent.ProcessType, 'Interactive');
  assert.equal(agent.LowPriorityIO, undefined);
});
