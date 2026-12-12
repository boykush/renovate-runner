import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstSeen, group, plan } from './policy.mjs';
import { issueBody, issueTitle, parseState, renderComment, reportBody, waitingFor } from './report.mjs';

const now = Date.parse('2026-12-12T00:00:00Z');
const DAY = 864e5;
const alert = (over = {}) => ({
  number: 1, state: 'OPEN', createdAt: '2026-12-11T00:00:00Z', fixedAt: null, ghsa: 'GHSA-a', cves: ['CVE-1'],
  severity: 'MODERATE', package: '@x/y', fixedIn: '2.0.0', updateError: null, pr: null, ...over,
});
const one = (alerts, kev = new Map()) => group('r', alerts, kev)[0];
// The issue as GitHub would hold it after the run that produced `next`.
const after = (next, over = {}) => ({ open: true, notPlanned: false, target: next.target, state: next.state, ...over });

test('each severity has its own deadline', () => {
  const target = (severity) => plan(one([alert({ severity })]), null, now).target;
  assert.deepEqual(['CRITICAL', 'HIGH', 'MODERATE', 'LOW'].map(target), ['2026-12-14', '2026-12-18', '2027-01-10', '2027-03-11']);
});

test('a lockfile migration keeps the first date, a relapse restarts it', () => {
  const reopened = alert({ number: 2, createdAt: '2026-12-10T00:00:00Z' });
  const closed = (fixedAt) => alert({ state: 'FIXED', createdAt: '2026-10-01T00:00:00Z', fixedAt });
  assert.equal(firstSeen(reopened, [closed('2026-12-09T23:59:57Z')]), Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(firstSeen(reopened, [closed('2026-12-10T00:00:03Z')]), Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(firstSeen(reopened, [closed('2026-11-01T00:00:00Z')]), Date.parse('2026-12-10T00:00:00Z'));
});

test('one package in one repository is one group, at its worst and newest', () => {
  const g = one([alert({ fixedIn: '7.18.0' }), alert({ ghsa: 'GHSA-b', severity: 'HIGH', fixedIn: '7.9.3' }), alert({ state: 'DISMISSED', fixedIn: '9.0.0' })]);
  assert.equal(g.alerts.length, 2);
  assert.equal(g.severity, 'HIGH');
  assert.equal(issueTitle(g), '[r] @x/y を 7.18.0 以上へ');
});

test('a date a person moved is kept, and silences the notification', () => {
  const g = one([alert({ createdAt: '2026-10-01T00:00:00Z' })]);
  const first = plan(g, null, now);
  assert.deepEqual(first.events, ['overdue']);
  assert.deepEqual(plan(g, after(first), now).events, []);
  const moved = plan(g, after(first, { target: '2027-02-01' }), now);
  assert.equal(moved.target, '2027-02-01');
  assert.equal(moved.setTarget, false);
  assert.deepEqual(moved.events, []);
  const cleared = plan(g, after(first, { target: null }), now);
  assert.equal(cleared.setTarget, false);
});

test('exploitation found later pulls the date in', () => {
  const first = plan(one([alert()]), null, now);
  const next = plan(one([alert()], new Map([['CVE-1', '2026-12-12']])), after(first, { target: '2027-02-01' }), now);
  assert.equal(next.target, '2026-12-15');
  assert.equal(next.setPriority, 'Urgent');
  assert.equal(next.events.length, 1);
});

test('the clock starts when a fix appears, once', () => {
  const old = { createdAt: '2026-01-01T00:00:00Z' };
  const waiting = plan(one([alert({ ...old, fixedIn: null })]), null, now);
  assert.equal(waiting.target, null);
  const fixed = plan(one([alert(old)]), after(waiting), now);
  assert.equal(fixed.target, '2027-01-11');
  const later = plan(one([alert(old)]), after(fixed), now + 2 * DAY);
  assert.equal(later.target, '2027-01-11');
  assert.equal(later.setTarget, false);
});

test('a fix for one advisory does not count the days it was missing', () => {
  const b = { ghsa: 'GHSA-b', createdAt: '2026-01-01T00:00:00Z' };
  const first = plan(one([alert(), alert({ ...b, fixedIn: null })]), null, now);
  const next = plan(one([alert(), alert(b)]), after(first), now);
  assert.equal(next.target, '2027-01-10');
});

test('the date follows when the worst advisory is gone', () => {
  const low = alert({ ghsa: 'GHSA-b', severity: 'LOW' });
  const first = plan(one([alert({ severity: 'HIGH' }), low]), null, now);
  assert.equal(first.target, '2026-12-18');
  assert.equal(plan(one([low]), after(first), now).target, '2027-03-11');
});

test('a relapse reopens with a new date, a person closing it as not planned is final', () => {
  const first = plan(one([alert({ createdAt: '2026-10-01T00:00:00Z' })]), null, now);
  const closed = { open: false, state: { ...first.state, closed: true } };
  const again = plan(one([alert()]), after(first, closed), now);
  assert.equal(again.reopen, true);
  assert.equal(again.target, '2027-01-10');
  assert.equal(plan(one([alert()]), after(first, { open: false, notPlanned: true }), now), null);
});

test('the state survives the issue body, whatever a package is called', () => {
  const g = one([alert({ package: 'a --> <b>`|' })]);
  const { state } = plan(g, null, now);
  assert.deepEqual(parseState(issueBody(g, state)), state);
});

test('a run sends one comment, mentioning the owner, or none', () => {
  const text = renderComment([{ kind: 'overdue', number: 5, target: '2026-12-01' }, { kind: 'soon', number: 6, target: null }], ['x']);
  assert.match(text, /^@boykush 🔴 期限超過 1件・🟡 期限間近 1件・⚠️ 確認できない repo 1件\n/);
  assert.match(text, /- #5（期限 2026-12-01）/);
  assert.equal(renderComment([], []), '');
});

test('update PRs are sorted by what they wait for', () => {
  const pr = (over) => ({
    repo: 'r', number: 1, title: 't', by: 'Renovate', createdAt: '2026-10-01T00:00:00Z',
    checks: 'SUCCESS', conflict: false, review: 'REVIEW_REQUIRED', automerge: false, ...over,
  });
  assert.equal(waitingFor(pr({ conflict: true, checks: 'FAILURE' })), 'conflict');
  assert.equal(waitingFor(pr({ checks: 'FAILURE', automerge: true })), 'failing');
  assert.equal(waitingFor(pr({ automerge: true })), 'automerge');
  assert.equal(waitingFor(pr()), 'review');
  assert.equal(waitingFor(pr({ review: 'APPROVED' })), 'ready');
  const body = reportBody({ now, prs: [pr(), pr({ number: 2, automerge: true })], prsUnreadable: [], unreadable: ['x'], kevAvailable: true, issuesUrl: 'u' });
  assert.match(body, /止まっている更新 PR（1）/);
  assert.match(body, /自動で進む PR（1）/);
  assert.deepEqual(parseState(body), { unreadable: ['x'] });
});
