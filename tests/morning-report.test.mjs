import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMorningStatus, formatMorningStatus } from '../scripts/report-morning-status.mjs';

const url = n => `https://note.com/writer/n/${n}`;
const listing = n => ({ site: 'note', url: url(n) });
const discovery = (news, popular = []) => ({ observedAt: '2026-10-15T14:00:00Z',
  new: { note: news.map(listing) }, popular: { note: popular.map(listing) }, stale: {},
  sources: ['new', 'popular'].map(kind => ({ site: 'note', kind, status: 'ok', label: `note ${kind}` })) });
const queue = items => ({ items });
const saved = (n, overrides = {}) => ({ artifactsComplete: true, report: {
  id: n, article: { site: 'note', url: url(n) }, source: { scopeStatus: 'verified_public', unreadImageCount: 0 },
  decision: { recommendation: 'hold' }, ...overrides } });

test('新着と人気をURLで照合し、重複は両枠へ計上する。購入holdでも観測完了なら評価成功', () => {
  const status = buildMorningStatus({ discovery: discovery(['same', 'pending', 'same'], ['same']),
    queue: queue([{ url: url('same'), site: 'note', status: 'evaluated', reportId: 'same', lastReadFailure: { reason: 'old' } }]),
    reportStates: new Map([['same', saved('same')]]) });
  assert.equal(status.rows.note.new.acquired, 2);
  assert.equal(status.rows.note.new.evaluated, 1);
  assert.equal(status.rows.note.new.held, 1);
  assert.equal(status.rows.note.popular.evaluated, 1);
  assert.equal(status.overlap, 1);
  assert.match(formatMorningStatus(status), /評価成功\n\n1\. Brain：[\s\S]*2\. note：新着1\/50件・人気1\/8件/);
});

test('前回候補が残っても取得失敗時は取得成功・評価成功へ数えない', () => {
  const state = discovery(['old']); state.stale.note_new = true;
  state.sources[0].status = 'failed';
  const status = buildMorningStatus({ discovery: state, queue: queue([{ url: url('old'), site: 'note', reportId: 'old' }]),
    reportStates: new Map([['old', saved('old')]]) });
  assert.equal(status.rows.note.new.acquired, null);
  assert.equal(status.rows.note.new.evaluated, null);
  assert.match(formatMorningStatus(status), /note：新着：取得失敗・未確認/);
});

test('部分評価、失われたMarkdown、記事URL不一致は保留として残す', () => {
  const status = buildMorningStatus({ discovery: discovery(['partial', 'missing', 'wrong', 'full']),
    queue: queue(['partial', 'missing', 'wrong', 'full'].map(id => ({ site: 'note', url: url(id), reportId: id, status: 'evaluated' }))),
    reportStates: new Map([
      ['partial', saved('partial', { source: { scopeStatus: 'partial', unreadImageCount: 1 } })],
      ['missing', { ...saved('missing'), artifactsComplete: false }],
      ['wrong', saved('different')], ['full', saved('full')],
    ]) });
  assert.equal(status.rows.note.new.evaluated, 1);
  assert.equal(status.rows.note.new.held, 3);
});

test('確認済み対象外は評価成功や保留に水増しせず別記し、過去分の待機も別記する', () => {
  const status = buildMorningStatus({ discovery: discovery(['free', 'unknown']), queue: queue([
    { site: 'note', url: url('free'), status: 'ineligible', ineligibleReason: 'free' },
    { site: 'note', url: url('old'), status: 'pending' },
  ]) });
  assert.equal(status.rows.note.new.excluded, 1);
  assert.equal(status.rows.note.new.held, 1);
  assert.equal(status.carryover.note, 1);
  assert.match(formatMorningStatus(status), /対象外.*note 新着1件/);
});

test('50件到達しても一部検索語の失敗は要確認へ残す。集計時刻はJSTで出す', () => {
  const state = discovery(Array.from({ length: 50 }, (_, n) => `a${n}`));
  state.sources.push({ site: 'note', kind: 'new', status: 'failed', label: 'note スピ', error: 'TIMEOUT' });
  const status = buildMorningStatus({ discovery: state, queue: queue([]), now: '2026-10-15T21:00:00Z' });
  assert.equal(status.rows.note.new.acquired, 50);
  assert.ok(status.warnings.includes('note スピ：TIMEOUT'));
  assert.match(formatMorningStatus(status), /集計：2026-10-16 06:00 JST/);
});

test('取得失敗の継続と試行記録、未読画像、持ち越し理由を説明する', () => {
  const status = buildMorningStatus({ discovery: discovery(['failed', 'image'], ['image']), queue: queue([
    { site: 'note', url: url('failed'), status: 'pending', lastReadFailure: {
      reason: '前回未確認\nPUBLIC_READ_FAILED HTTP_404', attemptCount: 4, at: '2026-10-15T20:00:00Z' } },
    { site: 'note', url: url('image'), status: 'evaluated', reportId: 'image' },
    { site: 'note', url: url('old'), status: 'pending', lastReadFailure: { reason: 'TIMEOUT', attemptCount: 3 } },
  ]), reportStates: new Map([['image', saved('image', { source: { scopeStatus: 'partial', unreadImageCount: 2 } })]]) });
  assert.equal(status.holdReasons.note.find(reason => reason.key === 'unread_images').count, 1);
  const output = formatMorningStatus(status);
  assert.match(output, /再試行済み1件・記録最大4回/);
  assert.match(output, /HTTP_404/);
  assert.match(output, /画像未確認1件/);
  assert.match(output, /noteの持ち越し理由：取得失敗/);
  assert.match(output, /次の対応：/);
});

test('否定文や推測からトークン上限を捏造せず、明示された実行エラー証拠だけを使う', () => {
  const blocker = { status: 'OPEN', code: 'token_limit', source: 'execution_error',
    observedAt: '2026-10-15T20:00:00Z', evidence: '実際のmaximum context lengthエラー' };
  const status = buildMorningStatus({ discovery: discovery(['unknown', 'proven', 'no-evidence']), queue: queue([
    { site: 'note', url: url('unknown'), status: 'pending', lastReadFailure: { reason: 'トークン上限に達した記録はありません' } },
    { site: 'note', url: url('proven'), status: 'pending', processingBlocker: blocker },
    { site: 'note', url: url('no-evidence'), status: 'pending', processingBlocker: { ...blocker, evidence: '' } },
  ]) });
  assert.equal(status.holdReasons.note.find(reason => reason.key === 'token_limit').count, 1);
  assert.equal(status.holdReasons.note.find(reason => reason.key === 'pending').count, 1);
  assert.equal(status.holdReasons.note.find(reason => reason.key === 'read_failed').count, 1);
});

test('公開readerの起動・通信・HTTP失敗コードを保留理由へ残す', () => {
  for (const code of ['BROWSER_LAUNCH_FAILED', 'DNS_RESOLUTION_FAILED', 'NETWORK_FAILED', 'HTTP_503']) {
    const status = buildMorningStatus({ discovery: discovery(['failed']), queue: queue([
      { site: 'note', url: url('failed'), status: 'pending', lastReadFailure: {
        reason: JSON.stringify({ status: 'failed', stage: 'navigation', code }), attemptCount: 1 } },
    ]) });
    assert.deepEqual(status.holdReasons.note[0].codes, [code]);
    assert.ok(formatMorningStatus(status).includes(code));
  }
});

test('同じ理由で2回続けて保留した記事を、理由別・再挑戦時刻つきで朝の報告に出す',()=>{
 const status=buildMorningStatus({discovery:discovery([]),queue:queue([
  {site:'note',url:url('deferred-a'),status:'pending',processingBlocker:{status:'OPEN',source:'execution_error',evidence:'STAGE:TIMEOUT',failureCount:2,retryAfter:'2026-10-16T03:00:00Z'}},
  {site:'tips',url:'https://tips.jp/u/writer/a/deferred-b',status:'needs_review',processingBlocker:{status:'OPEN',source:'execution_error',evidence:'STAGE:TIMEOUT',failureCount:3,retryAfter:'2026-10-16T04:00:00Z'}},
  {site:'brain',url:'https://brain-market.com/u/writer/a/deferred-c',status:'pending',processingBlocker:{status:'OPEN',source:'execution_error',evidence:'EVALUATE:PUBLIC_SCOPE_UNCONFIRMED',failureCount:2,retryAfter:'2026-10-16T02:00:00Z'}},
  {site:'note',url:url('already-due'),status:'pending',processingBlocker:{status:'OPEN',source:'execution_error',evidence:'STAGE:TIMEOUT',failureCount:2,retryAfter:'2026-10-15T20:00:00Z'}}
 ]),now:'2026-10-15T21:00:00Z'});
 assert.deepEqual(status.deferredRetries.map(g=>[g.reason,g.count]),[['STAGE:TIMEOUT',2],['EVALUATE:PUBLIC_SCOPE_UNCONFIRMED',1]]);
 assert.match(formatMorningStatus(status),/同じ理由で後回し・自動再挑戦待ち：3件/);
 assert.match(formatMorningStatus(status),/次回再挑戦：2026-10-16 11:00 JST以降/);
});

test('要修正を理由別に集計し、最後の失敗と読取段階を上位5件まで表示する', () => {
  const items = Array.from({ length: 7 }, (_, n) => ({ site: 'note', url: url(`fix-${n}`), status: 'pending',
    processingBlocker: { status: 'NEEDS_FIX', evidence: 'EVALUATE:PUBLIC_SCOPE_UNCONFIRMED', failureCount: 5 + n,
      observedAt: `2026-10-15T${String(10 + n).padStart(2, '0')}:00:00Z`, ...(n === 6 ? { readerStage: 'scope_capture' } : {}) } }));
  items.push({ site: 'brain', url: 'https://brain-market.com/u/writer/a/image-fix', status: 'pending',
    processingBlocker: { status: 'NEEDS_FIX', evidence: 'EVALUATE:PUBLIC_IMAGES_UNCONFIRMED', failureCount: 5,
      observedAt: '2026-10-15T20:00:00Z' } });
  const status = buildMorningStatus({ discovery: discovery([]), queue: queue(items), now: '2026-10-15T21:00:00Z' });
  assert.deepEqual(status.requiredFixes.map(group => [group.reason, group.count, group.articles.length]), [
    ['EVALUATE:PUBLIC_SCOPE_UNCONFIRMED', 7, 5], ['EVALUATE:PUBLIC_IMAGES_UNCONFIRMED', 1, 1],
  ]);
  const output = formatMorningStatus(status);
  assert.match(output, /要修正（評価待ちに残り、対象外ではありません）/);
  assert.match(output, /EVALUATE:PUBLIC_SCOPE_UNCONFIRMED：7件/);
  assert.match(output, /他2件/);
  assert.match(output, /失敗11回/);
  assert.match(output, /読取段階scope_capture/);
  assert.match(output, /EVALUATE:PUBLIC_IMAGES_UNCONFIRMED：1件/);
});

test('成功した評価に古い停止理由が残っていても保留理由には使わない', () => {
  const status = buildMorningStatus({ discovery: discovery(['done']), queue: queue([
    { site: 'note', url: url('done'), reportId: 'done', status: 'evaluated', processingBlocker: {
      status: 'OPEN', code: 'token_limit', source: 'execution_error', observedAt: '2026-10-14T20:00:00Z', evidence: 'old' } },
  ]), reportStates: new Map([['done', saved('done')]]) });
  assert.equal(status.rows.note.new.held, 0);
  assert.equal(status.holdReasons.note.length, 0);
});
