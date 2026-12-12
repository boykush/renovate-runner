const API = 'https://api.github.com';
const KEV = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

// The run's log is public and the responses name private repositories, so an error
// carries the status alone.
export class RequestError extends Error {
  constructor(what, status) {
    super(`${what}: ${status}`);
    this.status = status;
  }
}

async function rest(token, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new RequestError(`REST ${method}`, res.status);
  return res.json();
}

export async function listRepos(token, owner) {
  // An installation token answers the first path, a person's token (a local dry run) the second.
  const pages = async (path, pick) => {
    const all = [];
    for (let page = 1; ; page++) {
      const items = pick(await rest(token, 'GET', `${path}per_page=100&page=${page}`));
      all.push(...items);
      if (items.length < 100) return all;
    }
  };
  let repos;
  try {
    repos = await pages('/installation/repositories?', (r) => r.repositories);
  } catch (e) {
    if (e.status !== 403) throw e;
    repos = await pages('/user/repos?affiliation=owner&', (r) => r);
  }
  return repos
    .filter((r) => r.owner.login === owner && !r.fork && !r.archived)
    .map((r) => r.name)
    .sort();
}

const QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    hasVulnerabilityAlertsEnabled
    vulnerabilityAlerts(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number state createdAt fixedAt
        securityAdvisory { ghsaId identifiers { type value } }
        securityVulnerability { severity package { name } firstPatchedVersion { identifier } }
        dependabotUpdate { error { errorType } pullRequest { number state } }
      }
    }
  }
}`;

// null when the alerts cannot be read: an empty list would pass for "nothing to fix".
export async function listAlerts(token, owner, name) {
  const alerts = [];
  let after = null;
  try {
    do {
      const { data, errors } = await rest(token, 'POST', '/graphql', {
        query: QUERY,
        variables: { owner, name, after },
      });
      if (errors?.length || !data?.repository?.hasVulnerabilityAlertsEnabled) return null;
      const page = data.repository.vulnerabilityAlerts;
      alerts.push(...page.nodes.map(toAlert));
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
  } catch {
    return null;
  }
  return alerts;
}

function toAlert(n) {
  const pr = n.dependabotUpdate?.pullRequest;
  return {
    number: n.number,
    state: n.state,
    createdAt: n.createdAt,
    fixedAt: n.fixedAt,
    ghsa: n.securityAdvisory.ghsaId,
    cves: n.securityAdvisory.identifiers.filter((i) => i.type === 'CVE').map((i) => i.value),
    severity: n.securityVulnerability.severity,
    package: n.securityVulnerability.package.name,
    fixedIn: n.securityVulnerability.firstPatchedVersion?.identifier ?? null,
    updateError: n.dependabotUpdate?.error?.errorType ?? null,
    pr: pr?.state === 'OPEN' ? pr.number : null,
  };
}

const UPDATERS = { dependabot: 'Dependabot', 'boykush-renovate-app': 'Renovate' };

const PRS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: OPEN) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title createdAt mergeable reviewDecision
        author { __typename login }
        autoMergeRequest { enabledAt }
        labels(first: 20) { nodes { name } }
        statusCheckRollup { state }
      }
    }
  }
}`;

// The update PRs waiting in one repository; null when they cannot be read.
export async function listUpdatePrs(token, owner, name) {
  const prs = [];
  let after = null;
  try {
    do {
      const { data, errors } = await rest(token, 'POST', '/graphql', {
        query: PRS_QUERY,
        variables: { owner, name, after },
      });
      if (errors?.length || !data?.repository) return null;
      const page = data.repository.pullRequests;
      prs.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
  } catch {
    return null;
  }
  return prs
    .filter((n) => n.author?.__typename === 'Bot' && Object.hasOwn(UPDATERS, n.author.login))
    .map((n) => ({
      repo: name,
      number: n.number,
      title: n.title,
      by: UPDATERS[n.author.login],
      createdAt: n.createdAt,
      checks: n.statusCheckRollup?.state ?? null,
      conflict: n.mergeable === 'CONFLICTING',
      review: n.reviewDecision,
      automerge: n.autoMergeRequest !== null || n.labels.nodes.some((l) => l.name === 'automerge'),
    }));
}

// The issues of one repository. With `log`, writes are described there instead of made.
export async function issueStore(token, owner, name, log) {
  const base = `/repos/${owner}/${name}/issues`;
  const { data } = await rest(token, 'POST', '/graphql', {
    query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { issueFields(first: 50) {
      nodes { ... on IssueFieldDate { name fullDatabaseId } ... on IssueFieldSingleSelect { name fullDatabaseId } } } } }`,
    variables: { owner, name },
  });
  const fields = new Map((data?.repository?.issueFields?.nodes ?? []).map((f) => [f.name, Number(f.fullDatabaseId)]));
  for (const needed of ['Priority', 'Target date']) {
    if (!fields.has(needed)) throw new RequestError(`issue field ${needed}`, 'missing');
  }
  let dry = 0;
  const write = async (method, path, body) => {
    if (!log) return rest(token, method, path, body);
    log.push(`${method} ${path}\n${Object.entries(body).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}`);
    return { number: `new-${++dry}` };
  };

  return {
    async list(label) {
      const all = [];
      for (let page = 1; ; page++) {
        const items = await rest(token, 'GET', `${base}?labels=${label}&state=all&per_page=100&page=${page}`);
        all.push(...items);
        if (items.length < 100) break;
      }
      return all.map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body ?? '',
        open: i.state === 'open',
        notPlanned: i.state_reason === 'not_planned',
        target: i.issue_field_values?.find((v) => v.issue_field_id === fields.get('Target date'))?.value ?? null,
      }));
    },
    create: async (title, body, labels) => (await write('POST', base, { title, body, labels })).number,
    update: (number, changes) => write('PATCH', `${base}/${number}`, changes),
    comment: (number, body) => write('POST', `${base}/${number}/comments`, { body }),
    async setFields(number, values) {
      const list = Object.entries(values).map(([field, value]) => ({ field_id: fields.get(field), value }));
      if (list.length) await write('POST', `${base}/${number}/issue-field-values`, { issue_field_values: list });
    },
  };
}

// null when the catalog is unreachable; a third party's outage must not stop the check.
export async function fetchKev() {
  try {
    const res = await fetch(KEV, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return null;
    const { vulnerabilities } = await res.json();
    return vulnerabilities.length ? new Map(vulnerabilities.map((v) => [v.cveID, v.dateAdded])) : null;
  } catch {
    return null;
  }
}
