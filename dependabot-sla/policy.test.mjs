import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluate, events, firstSeen } from './policy.mjs';
import { parseState, renderBody, renderComment, waitingFor } from './report.mjs';

const now = Date.parse('2026-12-12T00:00:00Z');
const empty = { rows: {}, unreadable: [] };
const alert = (over = {}) => ({
  number: 1, state: 'OPEN', createdAt: '2026-12-01T00:00:00Z', fixedAt: null, ghsa: 'GHSA-a', cves: ['CVE-1'],
  severity: 'HIGH', package: '@x/y', fixedIn: '2.0.0', updateError: null, pr: null, ...over,
});
const run = (alerts, { previous = empty, kev = new Map(), at = now } = {}) =>
  evaluate({ repos: [{ name: 'r', alerts }], kev, previous, now: at });
const only = (state) => Object.values(state.rows)[0];

test('each severity has its own deadline', () => {
  const due = (severity) => only(run([alert({ severity })])).due.slice(0, 10);
  assert.deepEqual(['CRITICAL', 'HIGH', 'MODERATE', 'LOW'].map(due), ['2026-12-04', '2026-12-08', '2026-12-31', '2027-03-01']);
  assert.equal(only(run([alert({ severity: 'CRITICAL' })])).status, 'overdue');
});

test('a lockfile migration keeps the first date, a relapse restarts it', () => {
  const reopened = alert({ number: 2, createdAt: '2026-12-10T00:00:00Z' });
  const closed = (fixedAt) => alert({ state: 'FIXED', createdAt: '2026-10-01T00:00:00Z', fixedAt });
  assert.equal(firstSeen(reopened, [closed('2026-12-09T23:59:57Z')]), Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(firstSeen(reopened, [closed('2026-12-10T00:00:03Z')]), Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(firstSeen(reopened, [closed('2026-11-01T00:00:00Z')]), Date.parse('2026-12-10T00:00:00Z'));
});

test('without a fix there is no deadline, and the clock starts when one appears', () => {
  const waiting = run([alert({ createdAt: '2026-01-01T00:00:00Z', fixedIn: null })]);
  assert.equal(only(waiting).status, 'no-fix');
  const fixed = run([alert({ createdAt: '2026-01-01T00:00:00Z' })], { previous: waiting });
  assert.equal(only(fixed).due.slice(0, 10), '2026-12-19');
  const later = run([alert({ createdAt: '2026-01-01T00:00:00Z' })], { previous: fixed, at: now + 864e5 });
  assert.equal(only(later).due.slice(0, 10), '2026-12-19');
});

test('a known exploited one is due in days, and stays so while the catalog is down', () => {
  const kev = new Map([['CVE-1', '2026-12-11']]);
  const low = [alert({ severity: 'LOW' })];
  const listed = run(low, { kev });
  assert.equal(only(listed).due.slice(0, 10), '2026-12-14');
  assert.equal(only(run(low, { previous: listed, kev: null })).due.slice(0, 10), '2026-12-14');
});

test('a change is reported once', () => {
  const failing = [alert({ severity: 'CRITICAL', createdAt: '2026-12-11T00:00:00Z', updateError: 'x' })];
  const first = run(failing);
  assert.deepEqual(events(empty, first).map((e) => e.kind), ['critical', 'update-failed']);
  assert.deepEqual(events(first, run(failing, { previous: first })), []);
});

test('an unreadable repository is reported and keeps its rows', () => {
  const first = run([alert()]);
  const second = run(null, { previous: first });
  assert.deepEqual(second.rows, first.rows);
  assert.deepEqual(events(first, second), [{ kind: 'unreadable', repo: 'r' }]);
});

test('an update PR says what it waits for, and security fixes come first', () => {
  const pr = (over) => ({
    repo: 'r', number: 1, title: 't', by: 'Renovate', createdAt: '2026-10-01T00:00:00Z',
    checks: 'SUCCESS', conflict: false, review: 'REVIEW_REQUIRED', automerge: false, ...over,
  });
  assert.match(waitingFor(pr({ conflict: true, checks: 'FAILURE' })), /競合/);
  assert.match(waitingFor(pr({ checks: 'FAILURE', automerge: true })), /CI の修正/);
  assert.match(waitingFor(pr({ automerge: true })), /自動マージ/);
  assert.match(waitingFor(pr()), /承認/);
  assert.match(waitingFor(pr({ review: 'APPROVED' })), /✅/);
  const body = renderBody(empty, {
    now, kevAvailable: true, prsUnreadable: ['x'],
    prs: [pr(), pr({ number: 2, by: 'Dependabot', createdAt: '2026-12-11T00:00:00Z' })],
  });
  assert.ok(body.indexOf('#2]') < body.indexOf('#1]'));
  assert.match(body, /72日/);
  assert.match(body, /確認できない repo: `x`/);
});

test('a comment mentions the owner, and no change means no comment', () => {
  assert.match(renderComment([{ kind: 'unreadable', repo: 'r' }]), /^@boykush\n/);
  assert.equal(renderComment([]), '');
});

test('closed alerts leave the list', () => {
  assert.deepEqual(run([alert({ state: 'DISMISSED' }), alert({ state: 'FIXED' }), alert({ state: 'AUTO_DISMISSED' })]).rows, {});
});

test('the state survives the issue body, whatever a package is called', () => {
  const state = run([alert({ package: 'a --> <b>`|' })]);
  const body = renderBody(state, { now, kevAvailable: true });
  assert.deepEqual(parseState(body), state);
  assert.equal(body.match(/-->/g).length, 2);
  assert.match(renderComment([{ kind: 'critical', row: only(run([alert()])) }]), /`@x\/y`/);
});
