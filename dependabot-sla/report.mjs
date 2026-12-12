import { day } from './policy.mjs';

const OWNER = 'boykush';
const SEVERITY = { CRITICAL: 'critical', HIGH: 'high', MODERATE: 'medium', LOW: 'low' };
const EVENTS = { overdue: '🔴 期限超過', soon: '🟡 期限間近', kev: '🚨 悪用を確認', critical: '🚨 新しい critical' };
const STATE = /<!-- dependabot-sla:(.*) -->/;

// Names come out of lockfiles; code spans keep `@scope/name` from mentioning anyone.
const code = (s) => `\`${String(s).replace(/[`|\r\n]/g, '')}\``;

// What is kept must not be able to close the comment it is kept in.
export const renderState = (state) =>
  `<!-- dependabot-sla:${JSON.stringify(state).replace(/[<>]/g, (c) => (c === '<' ? '\\u003c' : '\\u003e'))} -->`;

export function parseState(body) {
  const found = STATE.exec(body ?? '');
  return found ? JSON.parse(found[1]) : null;
}

export const issueTitle = (g) =>
  `[${g.repo}] ${g.package} ${g.fixedIn ? `を ${g.fixedIn} 以上へ` : 'の修正版を待つ'}`;

export function issueBody(g, state) {
  const repo = `https://github.com/${OWNER}/${g.repo}`;
  let fix = 'まだ修正 PR を出していない';
  if (g.pr) fix = `[修正 PR #${g.pr}](${repo}/pull/${g.pr})`;
  else if (g.updateError) fix = `修正できず、**手で直す必要がある**（${code(g.updateError)}）`;
  else if (!g.fixedIn) fix = '修正版が出ていない。出た日から期限を数える';
  return [
    `**Dependabot:** ${fix}`,
    '',
    '| アラート | 重大度 | 修正版 | 検知 |',
    '|---|---|---|---|',
    ...g.alerts.map(
      (a) =>
        `| [${a.ghsa}](${repo}/security/dependabot/${a.number}) | ${SEVERITY[a.severity]}${a.kevSince ? '（悪用あり）' : ''} | ${a.fixedIn ? code(a.fixedIn) : '—'} | ${day(a.since)} |`,
    ),
    '',
    '直るか、Dependabot 側で dismiss すると、この Issue は自動で閉じる。Target date は変えてよく、変えた日付を期限として扱う。',
    '',
    renderState(state),
  ].join('\n');
}

const WAITING = [
  ['conflict', '⚔️ 競合'],
  ['failing', '❌ CI 失敗'],
  ['changes', '✏️ 指摘あり'],
  ['review', '👀 承認待ち'],
  ['ready', '✅ マージできる'],
  ['running', '⏳ CI 実行中'],
  ['automerge', '🤖 自動マージ待ち'],
];
const MOVES_BY_ITSELF = ['running', 'automerge'];

// The first thing in the way of the merge.
export function waitingFor(pr) {
  if (pr.conflict) return 'conflict';
  if (pr.checks === 'FAILURE' || pr.checks === 'ERROR') return 'failing';
  if (pr.checks === 'PENDING' || pr.checks === 'EXPECTED') return 'running';
  if (pr.review === 'CHANGES_REQUESTED') return 'changes';
  if (pr.automerge) return 'automerge';
  if (pr.review === 'REVIEW_REQUIRED') return 'review';
  return 'ready';
}

function renderPrs(prs, now) {
  const out = [];
  for (const repo of [...new Set(prs.map((p) => p.repo))].sort()) {
    out.push(`- **${repo}**`);
    for (const p of prs.filter((x) => x.repo === repo).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const days = Math.floor((now - Date.parse(p.createdAt)) / (24 * 60 * 60 * 1000));
      const lock = p.by === 'Dependabot' ? '🔒 ' : '';
      out.push(`  - ${lock}[#${p.number}](https://github.com/${OWNER}/${repo}/pull/${p.number}) ${code(p.title)} ${days}日`);
    }
  }
  return out;
}

export function reportBody({ now, prs, prsUnreadable, unreadable, kevAvailable, issuesUrl }) {
  const by = (kind) => prs.filter((p) => waitingFor(p) === kind);
  const own = prs.filter((p) => MOVES_BY_ITSELF.includes(waitingFor(p)));
  const out = [
    `最終確認: ${new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ')} JST`,
    '',
    `脆弱性は [1件ずつの Issue](${issuesUrl}) が Target date を持つ。ここは全 repo の更新 PR の一覧と、期限の通知先。`,
  ];
  if (unreadable.length) out.push('', `⚠️ アラートを確認できない repo: ${unreadable.map(code).join('、')}`);
  if (prsUnreadable.length) out.push('', `⚠️ PR を確認できない repo: ${prsUnreadable.map(code).join('、')}`);
  if (!kevAvailable) out.push('', '⚠️ 悪用が確認された脆弱性の一覧（CISA KEV）を取得できなかった。');
  out.push('', `## 止まっている更新 PR（${prs.length - own.length}）`);
  for (const [kind, title] of WAITING) {
    if (MOVES_BY_ITSELF.includes(kind) || !by(kind).length) continue;
    out.push('', `### ${title}（${by(kind).length}）`, '', ...renderPrs(by(kind), now));
  }
  if (own.length) {
    out.push('', '<details>', `<summary>自動で進む PR（${own.length}）</summary>`, '', ...renderPrs(own, now), '', '</details>');
  }
  out.push('', renderState({ unreadable }));
  return out.join('\n');
}

// One comment a run, however much changed: each one is a push notification. Its first
// line is what the phone shows. GitHub Mobile pushes a mention, not a plain comment.
export function renderComment(events, newlyUnreadable) {
  const lists = Object.entries(EVENTS)
    .map(([kind, title]) => [title, events.filter((e) => e.kind === kind)])
    .filter(([, list]) => list.length);
  const heads = lists.map(([title, list]) => `${title} ${list.length}件`);
  if (newlyUnreadable.length) heads.push(`⚠️ 確認できない repo ${newlyUnreadable.length}件`);
  if (!heads.length) return '';
  const out = [`@${OWNER} ${heads.join('・')}`];
  for (const [title, list] of lists) {
    out.push('', `**${title}**`, '', ...list.map((e) => `- #${e.number}${e.target ? `（期限 ${e.target}）` : ''}`));
  }
  if (newlyUnreadable.length) out.push('', '**⚠️ 確認できない repo**', '', ...newlyUnreadable.map((r) => `- ${code(r)}`));
  return out.join('\n');
}
