import { writeFileSync } from 'node:fs';
import { fetchKev, listAlerts, listRepos, listUpdatePrs, rest } from './github.mjs';
import { evaluate, events } from './policy.mjs';
import { parseState, renderBody, renderComment } from './report.mjs';

const OWNER = 'boykush';
// Private, unlike this repository: the list names private repositories and what is open in them.
const ISSUES = `/repos/${OWNER}/github-management/issues`;
const LABEL = 'dependabot-sla';
const TITLE = 'Dependabot アラートの期限';

async function main() {
  const { ALERTS_TOKEN, ISSUES_TOKEN, DRY_RUN_FILE } = process.env;
  const now = Date.now();

  const names = await listRepos(ALERTS_TOKEN, OWNER);
  const repos = [];
  for (const name of names) repos.push({ name, alerts: await listAlerts(ALERTS_TOKEN, OWNER, name) });
  if (!repos.some((r) => r.alerts)) throw new Error('no repository could be read');
  const kev = await fetchKev();
  const waiting = [];
  for (const name of names) waiting.push({ name, prs: await listUpdatePrs(ALERTS_TOKEN, OWNER, name) });

  let [issue] = await rest(ISSUES_TOKEN, 'GET', `${ISSUES}?labels=${LABEL}&state=all&per_page=1`);
  const previous = parseState(issue?.body);
  const current = evaluate({ repos, kev, previous, now });
  const body = renderBody(current, {
    now,
    kevAvailable: kev !== null,
    prs: waiting.flatMap((w) => w.prs ?? []),
    prsUnreadable: waiting.filter((w) => !w.prs).map((w) => w.name),
  });
  const comment = renderComment(events(previous, current));

  if (DRY_RUN_FILE) {
    writeFileSync(DRY_RUN_FILE, `${body}\n\n---- comment ----\n${comment}\n`, { mode: 0o600 });
    return;
  }

  issue ??= await rest(ISSUES_TOKEN, 'POST', ISSUES, { title: TITLE, labels: [LABEL], assignees: [OWNER] });
  // The comment goes first: if the body then fails to save, the next run repeats the
  // notification instead of losing it.
  if (comment) await rest(ISSUES_TOKEN, 'POST', `${ISSUES}/${issue.number}/comments`, { body: comment });
  await rest(ISSUES_TOKEN, 'PATCH', `${ISSUES}/${issue.number}`, { body, state: 'open' });
}

main().then(
  () => console.log('Dependabot SLA check finished'),
  (e) => {
    // This log is public: a RequestError holds only a status, and anything else only its kind.
    console.log(`::error::Dependabot SLA check failed (${e.status ? e.message : e.name})`);
    process.exitCode = 1;
  },
);
