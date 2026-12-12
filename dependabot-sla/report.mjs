const OWNER = 'boykush';
const SEVERITY = { CRITICAL: 'critical', HIGH: 'high', MODERATE: 'medium', LOW: 'low' };
const SECTIONS = [
  ['overdue', '🔴 期限超過'],
  ['soon', '🟡 期限間近'],
  ['ok', '🟢 期限内'],
  ['no-fix', '⚪ 修正版待ち（期限なし）'],
];
const EVENTS = {
  overdue: '🔴 期限を過ぎた',
  soon: '🟡 期限が近い',
  kev: '🚨 悪用が確認された',
  critical: '🚨 新しい critical',
  'update-failed': '🔧 Dependabot が修正できなかった（手動対応）',
};
const STATE = /<!-- state:(.*) -->/;

const date = (iso) => new Date(Date.parse(iso) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
// Names come out of lockfiles; code spans keep `@scope/name` from mentioning anyone.
const code = (s) => `\`${String(s).replace(/[`|\r\n]/g, '')}\``;
const alertLink = (row) =>
  `[${row.ghsa}](https://github.com/${OWNER}/${row.repo}/security/dependabot/${row.number})`;
const severity = (row) => `${SEVERITY[row.severity]}${row.kevSince ? '（悪用あり）' : ''}`;

function fix(row) {
  if (row.pr) return `[PR](https://github.com/${OWNER}/${row.repo}/pull/${row.pr})`;
  if (row.updateError) return `手動対応（${code(row.updateError)}）`;
  return row.fixedIn ? 'PR なし' : '—';
}

// The first thing in the way of the merge.
export function waitingFor(pr) {
  if (pr.conflict) return '⚔️ 競合の解消';
  if (pr.checks === 'FAILURE' || pr.checks === 'ERROR') return '❌ CI の修正';
  if (pr.checks === 'PENDING' || pr.checks === 'EXPECTED') return '⏳ CI の完了';
  if (pr.review === 'CHANGES_REQUESTED') return '✏️ 指摘への対応';
  if (pr.automerge) return '🤖 自動マージ';
  if (pr.review === 'REVIEW_REQUIRED') return '👀 承認';
  return '✅ マージ';
}

function renderPrs(prs, unreadable, now) {
  const out = ['', `## 更新 PR（${prs.length}）`, ''];
  if (unreadable.length) out.push(`⚠️ PR を確認できない repo: ${unreadable.map(code).join('、')}`, '');
  if (!prs.length) return out;
  out.push('| 経過 | 出した側 | repo | PR | 待っているもの |', '|---|---|---|---|---|');
  // Dependabot opens PRs only to fix a vulnerability, so its come before version updates.
  const order = (p) => `${p.by === 'Dependabot' ? 0 : 1}${p.createdAt}`;
  for (const p of [...prs].sort((a, b) => order(a).localeCompare(order(b)))) {
    const days = Math.floor((now - Date.parse(p.createdAt)) / (24 * 60 * 60 * 1000));
    const by = p.by === 'Dependabot' ? '🔒 Dependabot' : p.by;
    out.push(
      `| ${days}日 | ${by} | ${code(p.repo)} | [#${p.number}](https://github.com/${OWNER}/${p.repo}/pull/${p.number}) ${code(p.title)} | ${waitingFor(p)} |`,
    );
  }
  return out;
}

export function renderBody(current, { now, kevAvailable, prs = [], prsUnreadable = [] }) {
  const rows = Object.values(current.rows);
  const out = [
    `最終確認: ${new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ')} JST`,
    '',
    '本文は [renovate-runner](https://github.com/boykush/renovate-runner) の `dependabot-sla` が毎回書き直す。対応しないと決めたものは、Dependabot のアラートを dismiss すると消える。',
  ];
  if (!kevAvailable) out.push('', '⚠️ 悪用が確認された脆弱性の一覧（CISA KEV）を取得できず、前回の結果を使っている。');
  if (current.unreadable.length) {
    out.push('', `## ⚠️ 確認できない repo`, '', ...current.unreadable.map((r) => `- ${code(r)}`));
  }
  if (!rows.length) out.push('', 'open のアラートは無い。');
  for (const [status, title] of SECTIONS) {
    if (status === 'ok') out.push(...renderPrs(prs, prsUnreadable, now));
    const list = rows
      .filter((r) => r.status === status)
      .sort((a, b) => (a.due ?? a.since).localeCompare(b.due ?? b.since));
    if (!list.length) continue;
    out.push('', `## ${title}（${list.length}）`, '');
    out.push('| 期限 | 重大度 | repo | パッケージ | 修正版 | 修正 | アラート | 検知 |', '|---|---|---|---|---|---|---|---|');
    for (const r of list) {
      out.push(
        `| ${r.due ? date(r.due) : '—'} | ${severity(r)} | ${code(r.repo)} | ${code(r.package)} | ${r.fixedIn ? code(r.fixedIn) : '—'} | ${fix(r)} | ${alertLink(r)} | ${date(r.since)} |`,
      );
    }
  }
  // A package name must not be able to close the comment the state is kept in.
  out.push('', `<!-- state:${JSON.stringify(current).replace(/[<>]/g, (c) => (c === '<' ? '\\u003c' : '\\u003e'))} -->`);
  return out.join('\n');
}

export function parseState(body) {
  const found = STATE.exec(body ?? '');
  return found ? JSON.parse(found[1]) : { rows: {}, unreadable: [] };
}

export function renderComment(events) {
  if (!events.length) return '';
  // GitHub Mobile pushes a mention, not a comment on an issue one is assigned to.
  const out = [`@${OWNER}`, ''];
  for (const [kind, title] of Object.entries(EVENTS)) {
    const list = events.filter((e) => e.kind === kind).map((e) => e.row);
    if (!list.length) continue;
    out.push(`**${title}**`, '');
    for (const r of list) {
      out.push(`- ${code(r.repo)} ${code(r.package)} ${severity(r)} ${alertLink(r)}${r.due ? ` 期限 ${date(r.due)}` : ''}`);
    }
    out.push('');
  }
  const repos = events.filter((e) => e.kind === 'unreadable').map((e) => e.repo);
  if (repos.length) out.push('**⚠️ アラートを確認できない repo**', '', ...repos.map((r) => `- ${code(r)}`));
  return out.join('\n').trim();
}
