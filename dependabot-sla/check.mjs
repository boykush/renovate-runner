import { writeFileSync } from 'node:fs';
import { fetchKev, issueStore, listAlerts, listRepos, listUpdatePrs } from './github.mjs';
import { group, plan } from './policy.mjs';
import { issueBody, issueTitle, parseState, renderComment, renderState, reportBody } from './report.mjs';

const OWNER = 'boykush';
// Private, unlike this repository: the issues name private repositories and what is open in them.
const HOME = 'github-management';
const VULNERABILITY = 'vulnerability';
const REPORT = 'dependabot-sla';

async function main() {
  const { ALERTS_TOKEN, ISSUES_TOKEN, DRY_RUN_FILE } = process.env;
  const now = Date.now();
  const log = [];
  const store = await issueStore(ISSUES_TOKEN, OWNER, HOME, DRY_RUN_FILE ? log : null);

  const names = await listRepos(ALERTS_TOKEN, OWNER);
  const repos = [];
  for (const name of names) {
    repos.push({
      name,
      alerts: await listAlerts(ALERTS_TOKEN, OWNER, name),
      prs: await listUpdatePrs(ALERTS_TOKEN, OWNER, name),
    });
  }
  if (!repos.some((r) => r.alerts)) throw new Error('no repository could be read');
  const kev = await fetchKev();

  const issues = new Map();
  for (const issue of await store.list(VULNERABILITY)) {
    const state = parseState(issue.body);
    if (state?.key) issues.set(state.key, { ...issue, state });
  }

  const events = [];
  // Saved only after the comment: a run that dies before it notifies again, not never.
  const updates = [];
  const live = new Set();
  for (const repo of repos.filter((r) => r.alerts)) {
    for (const g of group(repo.name, repo.alerts, kev)) {
      live.add(g.key);
      const issue = issues.get(g.key);
      // While the catalog is down, what it said last time holds.
      if (!kev && issue?.state.kev) continue;
      const next = plan(g, issue ?? null, now);
      if (!next) continue;

      const title = issueTitle(g);
      const body = issueBody(g, next.state);
      const number =
        issue?.number ?? (await store.create(title, issueBody(g, { ...next.state, due: null, stage: null, kev: false, severity: null, priority: null }), [VULNERABILITY, `repo:${g.repo}`]));
      await store.setFields(number, {
        ...(next.setPriority && { Priority: next.setPriority }),
        ...(next.setTarget && next.target && { 'Target date': next.target }),
      });
      events.push(...next.events.map((kind) => ({ kind, number, target: next.target })));
      if (!issue || next.reopen || issue.title !== title || issue.body !== body) {
        updates.push([number, { title, body, state: 'open' }]);
      }
    }
  }

  const readable = new Set(repos.filter((r) => r.alerts).map((r) => r.name));
  for (const [key, issue] of issues) {
    const repo = key.slice(0, key.indexOf('/'));
    // A repository that could not be read says nothing about whether its alerts are gone.
    if (live.has(key) || !issue.open || (names.includes(repo) && !readable.has(repo))) continue;
    const body = issue.body.replace(renderState(issue.state), renderState({ ...issue.state, closed: true }));
    await store.update(issue.number, { body, state: 'closed', state_reason: 'completed' });
  }

  const [report] = await store.list(REPORT);
  const unreadable = repos.filter((r) => !r.alerts).map((r) => r.name);
  const before = parseState(report?.body)?.unreadable ?? [];
  const body = reportBody({
    now,
    prs: repos.flatMap((r) => r.prs ?? []),
    prsUnreadable: repos.filter((r) => !r.prs).map((r) => r.name),
    unreadable,
    kevAvailable: kev !== null,
    issuesUrl: `https://github.com/${OWNER}/${HOME}/issues?q=${encodeURIComponent(`is:issue is:open label:${VULNERABILITY}`)}`,
  });
  const number = report?.number ?? (await store.create('更新 PR と期限の通知', body, [REPORT]));
  const comment = renderComment(events, unreadable.filter((r) => !before.includes(r)));
  if (comment) await store.comment(number, comment);
  for (const update of updates) await store.update(...update);
  await store.update(number, { title: '更新 PR と期限の通知', body, state: 'open' });

  if (DRY_RUN_FILE) writeFileSync(DRY_RUN_FILE, `${log.join('\n\n')}\n`, { mode: 0o600 });
}

main().then(
  () => console.log('Dependabot SLA check finished'),
  (e) => {
    // This log is public: a RequestError holds only a status, and anything else only its kind.
    console.log(`::error::Dependabot SLA check failed (${e.status ? e.message : e.name})`);
    process.exitCode = 1;
  },
);
