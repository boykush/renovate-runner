const DAY = 24 * 60 * 60 * 1000;

// Days from detection to the deadline.
export const SLA_DAYS = { CRITICAL: 7, HIGH: 30, MODERATE: 90, LOW: 180 };
// CISA lists it as exploited in the wild, whatever its severity.
export const KEV_DAYS = 3;

const warnDays = (days) => Math.min(14, Math.ceil(days / 4));

export const keyOf = (repo, alert) => `${repo}|${alert.ghsa}|${alert.package}`;

// A lockfile migration closes every alert and opens it again under a new number. That is
// still the same exposure, so the clock keeps the first date; a later relapse restarts it.
export function firstSeen(alert, history) {
  let start = Date.parse(alert.createdAt);
  for (let moved = true; moved; ) {
    moved = false;
    for (const past of history) {
      if (past.ghsa !== alert.ghsa || past.package !== alert.package || !past.fixedAt) continue;
      const created = Date.parse(past.createdAt);
      const gap = start - Date.parse(past.fixedAt);
      if (created < start && Math.abs(gap) <= DAY) {
        start = created;
        moved = true;
      }
    }
  }
  return start;
}

// `previous` is the state the last run left in the issue: { rows: { [key]: row }, unreadable: [] }.
export function evaluate({ repos, kev, previous, now }) {
  const rows = {};
  const unreadable = [];

  for (const repo of repos) {
    if (!repo.alerts) {
      unreadable.push(repo.name);
      for (const [key, row] of Object.entries(previous.rows)) {
        if (row.repo === repo.name) rows[key] = row;
      }
      continue;
    }
    for (const alert of repo.alerts.filter((a) => a.state === 'OPEN')) {
      const key = keyOf(repo.name, alert);
      const before = previous.rows[key];
      let since = before ? Date.parse(before.since) : firstSeen(alert, repo.alerts);
      // Nobody can act before a fix exists, so the clock starts when one is first seen.
      if (before?.status === 'no-fix' && alert.fixedIn) since = now;

      // The same advisory can sit in several manifests of one repository.
      const twin = rows[key];
      if (twin) since = Math.min(since, Date.parse(twin.since));

      const listed = kev ? alert.cves.map((c) => kev.get(c)).filter(Boolean).sort()[0] : before?.kevSince;
      const fixedIn = alert.fixedIn ?? twin?.fixedIn ?? null;
      let due = null;
      let status = 'no-fix';
      if (fixedIn) {
        const days = SLA_DAYS[alert.severity];
        due = since + days * DAY;
        let warn = warnDays(days);
        if (listed) {
          const kevDue = Math.max(since, Date.parse(listed)) + KEV_DAYS * DAY;
          if (kevDue < due) {
            due = kevDue;
            warn = warnDays(KEV_DAYS);
          }
        }
        status = now > due ? 'overdue' : now > due - warn * DAY ? 'soon' : 'ok';
      }
      rows[key] = {
        repo: repo.name,
        ghsa: alert.ghsa,
        package: alert.package,
        severity: alert.severity,
        number: alert.number,
        fixedIn,
        since: new Date(since).toISOString(),
        due: due && new Date(due).toISOString(),
        status,
        kevSince: listed ?? null,
        updateError: alert.updateError ?? twin?.updateError ?? null,
        pr: alert.pr ?? twin?.pr ?? null,
      };
    }
  }
  return { rows, unreadable };
}

// Only a change is worth a notification; the issue body carries the rest.
export function events(previous, current) {
  const out = [];
  for (const [key, row] of Object.entries(current.rows)) {
    const before = previous.rows[key];
    const add = (kind) => out.push({ kind, row });
    if (row.status !== before?.status && (row.status === 'overdue' || row.status === 'soon')) add(row.status);
    else if (row.kevSince && !before?.kevSince) add('kev');
    else if (row.severity === 'CRITICAL' && !before) add('critical');
    if (row.updateError && !before?.updateError) add('update-failed');
  }
  for (const repo of current.unreadable) {
    if (!previous.unreadable.includes(repo)) out.push({ kind: 'unreadable', repo });
  }
  return out;
}
