const DAY = 24 * 60 * 60 * 1000;

// Days from detection to the deadline.
export const SLA_DAYS = { CRITICAL: 3, HIGH: 7, MODERATE: 30, LOW: 90 };
// CISA lists it as exploited in the wild, whatever its severity.
export const KEV_DAYS = 3;

const PRIORITY = { CRITICAL: 'Urgent', HIGH: 'High', MODERATE: 'Medium', LOW: 'Low' };
const RANK = ['LOW', 'MODERATE', 'HIGH', 'CRITICAL'];

// Deadlines are calendar days in the owner's time zone.
export const day = (ms) => new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

const warnDays = (days) => Math.min(14, Math.ceil(days / 4));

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

function newest(versions) {
  const parts = (v) => v.split(/[.+-]/).map((p) => Number.parseInt(p, 10) || 0);
  return [...versions].sort((a, b) => {
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    }
    return 0;
  })[0];
}

// One group is one piece of work: a package to raise in a repository, however many
// advisories that settles.
export function group(name, alerts, kev) {
  const groups = new Map();
  for (const alert of alerts.filter((a) => a.state === 'OPEN')) {
    const key = `${name}/${alert.package}`;
    const g = groups.get(key) ?? { key, repo: name, package: alert.package, alerts: [] };
    const listed = alert.cves.map((c) => kev?.get(c)).filter(Boolean).sort()[0] ?? null;
    g.alerts.push({ ...alert, since: firstSeen(alert, alerts), kevSince: listed });
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({
    ...g,
    severity: RANK[Math.max(...g.alerts.map((a) => RANK.indexOf(a.severity)))],
    kev: g.alerts.some((a) => a.kevSince),
    fixedIn: newest(g.alerts.map((a) => a.fixedIn).filter(Boolean)) ?? null,
    updateError: g.alerts.find((a) => a.updateError)?.updateError ?? null,
    pr: g.alerts.find((a) => a.pr)?.pr ?? null,
  }));
}

export const priority = (g) => (g.kev ? 'Urgent' : PRIORITY[g.severity]);

// The earliest deadline among the advisories that can be fixed; null when none can.
function deadline(g, from) {
  const due = g.alerts
    .filter((a) => a.fixedIn)
    .flatMap((a) => {
      const since = Math.max(a.since, from[a.ghsa] ?? 0);
      const dates = [since + SLA_DAYS[a.severity] * DAY];
      if (a.kevSince) dates.push(Math.max(since, Date.parse(a.kevSince)) + KEV_DAYS * DAY);
      return dates;
    });
  return due.length ? day(Math.min(...due)) : null;
}

function stage(g, target, now) {
  if (!target) return null;
  const left = (Date.parse(target) - Date.parse(day(now))) / DAY;
  if (left < 0) return 'overdue';
  return left <= warnDays(g.kev ? KEV_DAYS : SLA_DAYS[g.severity]) ? 'soon' : null;
}

// What to do with one group's issue. `issue` is { open, notPlanned, target, state } as
// GitHub has it now, `state` being what the last run left in its body; null for no issue.
export function plan(g, issue, now) {
  const last = issue?.state ?? null;
  const relapsed = Boolean(issue && !issue.open && last.closed);
  // Closed by a person as not planned: their decision stands.
  if (issue && !issue.open && !relapsed && issue.notPlanned) return null;

  const fresh = !issue || relapsed;
  // Nobody can act before a fix exists, so an advisory's clock starts when its fix is
  // first seen. `from` remembers that, or the next run would count from detection again.
  const from = {};
  for (const a of g.alerts.filter((x) => x.fixedIn && !fresh)) {
    if (last.waiting.includes(a.ghsa)) from[a.ghsa] = now;
    else if (last.from[a.ghsa]) from[a.ghsa] = last.from[a.ghsa];
  }
  const waiting = g.alerts.filter((a) => !a.fixedIn).map((a) => a.ghsa);
  const due = deadline(g, from);
  let target = fresh ? due : issue.target;
  if (!fresh && due) {
    if (target === last.due) target = due;
    // A person moved the date. Only a deadline that got earlier overrides that.
    else if (last.due === null || due < last.due) target = target && target < due ? target : due;
  }

  const current = stage(g, target, now);
  const events = [];
  if (current && current !== (fresh ? null : last.stage)) events.push(current);
  else if (g.kev && (fresh || !last.kev)) events.push('kev');
  else if (g.severity === 'CRITICAL' && (fresh || last.severity !== 'CRITICAL')) events.push('critical');

  return {
    reopen: Boolean(issue && !issue.open),
    target,
    setTarget: target !== (issue?.target ?? null),
    setPriority: fresh || last.priority !== priority(g) ? priority(g) : null,
    events,
    state: { key: g.key, due, from, waiting, stage: current, kev: g.kev, severity: g.severity, priority: priority(g), closed: false },
  };
}
