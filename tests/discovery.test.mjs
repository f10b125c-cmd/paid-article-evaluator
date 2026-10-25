import test from 'node:test';
import assert from 'node:assert/strict';
import { appendUniqueListings, canonicalArticleUrl, canonicalFavoriteUrl, chooseListings, discoveryLimitReached, mergeDiscovery, normalizeListing } from '../src/discovery/model.mjs';
import { buildDiscoverySync } from '../src/cloudflare/sync-sql.mjs';
import { applyReviewDecision, markArticleIneligible, nextPending, queueCounts, queueView, refreshEvaluationQueue, requeueNeedsFix } from '../src/discovery/evaluation-queue.mjs';

const item = (site, n) => ({ site, url: `https://${site === 'brain' ? 'brain-market.com' : site === 'note' ? 'note.com' : 'tips.jp'}${site === 'note' ? `/writer/n/${n}` : `/u/writer/a/${n}`}`,
  title: `記事${n}`, genre: 'SNS運用' });

test('公開記事URLだけを候補にし、追跡クエリを除く', () => {
  assert.equal(canonicalArticleUrl('brain', 'https://brain-market.com/u/name/a/id?utm_source=x'), 'https://brain-market.com/u/name/a/id');
  assert.equal(canonicalArticleUrl('note', 'https://note.jp/n/id'), null);
  assert.equal(canonicalArticleUrl('tips', 'https://tips.jp/search'), null);
  assert.deepEqual(normalizeListing('tips', { href: 'https://tips.jp/u/name/a/id', title: '記事のタイトル', genre: 'ビジネス', text: '記事のタイトル\nビジネス\n¥980' }),
    { site: 'tips', url: 'https://tips.jp/u/name/a/id', title: '記事のタイトル', genre: 'ビジネス', priceJPY: 980 });
  assert.equal(canonicalFavoriteUrl('https://note.com/writer/n/article?utm_source=x'), 'https://note.com/writer/n/article');
  assert.equal(canonicalFavoriteUrl('https://example.com/writer/n/article'), null);
  assert.equal(normalizeListing('brain', { href: 'https://brain-market.com/u/name/a/id', title: '記事タイトル', text: 'ビジネス\n記事タイトル\n¥980\n¥1,980' }).priceJPY, null);
  assert.equal(normalizeListing('brain', { href: 'https://brain-market.com/u/name/a/id', title: '記事タイトル', text: 'ビジネス\n記事タイトル\n50%還元 ¥980' }).priceJPY, null);
});

test('同じ理由で5回以上失敗した記事は要修正として評価待ちに残り、理由指定で回数をリセットして戻せる', () => {
  const entry = { ...item('note', 'needs-fix'), status: 'pending', processingBlocker: {
    status: 'OPEN', source: 'execution_error', evidence: 'EVALUATE:PUBLIC_SCOPE_UNCONFIRMED', failureCount: 8,
    observedAt: '2026-10-20T23:00:00.000Z', retryAfter: '2026-10-21T05:00:00.000Z' } };
  const queue = refreshEvaluationQueue({ items: [entry] }, null, [], '2026-10-21T06:00:00.000Z');
  assert.equal(queue.items[0].status, 'pending');
  assert.equal(queue.items[0].processingBlocker.status, 'NEEDS_FIX');
  assert.equal(queue.items[0].processingBlocker.failureCount, 8);
  assert.equal(queue.items[0].processingBlocker.retryAfter, undefined);
  assert.equal(nextPending(queue, 10).length, 0);
  assert.equal(queueCounts(queue).note.pending, 1);
  assert.equal(requeueNeedsFix(queue, 'EVALUATE:PUBLIC_SCOPE_UNCONFIRMED', new Date('2026-10-21T07:00:00.000Z')), 1);
  assert.equal(queue.items[0].status, 'pending');
  assert.equal(queue.items[0].processingBlocker.status, 'OPEN');
  assert.equal(queue.items[0].processingBlocker.failureCount, 0);
  assert.equal(queue.items[0].processingBlocker.retryAfter, '2026-10-21T07:00:00.000Z');
  assert.equal(nextPending(queue, 10).length, 1);
  assert.throws(() => requeueNeedsFix(queue, 'invalid'), { message: 'INVALID_REQUEUE_REASON' });
});

test('理由指定のinclude-open再キューは同理由の通常保留だけをリセットする', () => {
  const queue = { items: [
    { ...item('tips', 'open-scope'), status: 'pending', processingBlocker: { status: 'OPEN', evidence: 'EVALUATE:STAGING_SCOPE_UNCONFIRMED', failureCount: 1, retryAfter: '2026-10-26T09:00:00Z' } },
    { ...item('tips', 'other-reason'), status: 'pending', processingBlocker: { status: 'OPEN', evidence: 'STAGE:TIMEOUT', failureCount: 2, retryAfter: '2026-10-26T09:00:00Z' } },
  ] };
  assert.equal(requeueNeedsFix(queue, 'EVALUATE:STAGING_SCOPE_UNCONFIRMED', new Date('2026-10-26T08:30:00Z'), { includeOpen: true }), 1);
  assert.equal(queue.items[0].processingBlocker.failureCount, 0);
  assert.equal(queue.items[0].processingBlocker.retryAfter, '2026-10-26T08:30:00.000Z');
  assert.equal(queue.items[1].processingBlocker.failureCount, 2);
});

test('複数検索語の候補を交互に採用し、20件まで重複なく残す', () => {
  const shared = item('note', 'shared');
  const sources = [
    { site: 'note', kind: 'new', status: 'ok', items: [shared, ...Array.from({ length: 20 }, (_, n) => item('note', `a${n}`))] },
    { site: 'note', kind: 'new', status: 'ok', items: [shared, ...Array.from({ length: 20 }, (_, n) => item('note', `b${n}`))] },
  ];
  const chosen = chooseListings(sources, 'note', 'new', 20);
  assert.equal(chosen.length, 20);
  assert.equal(new Set(chosen.map(value => value.url)).size, 20);
  assert.ok(chosen.some(value => value.url.endsWith('/n/b0')));
});

test('Tips新着は1ページ目を先に取り、2ページ目で20件にする', () => {
  const chosen = chooseListings([
    { site: 'tips', kind: 'new', status: 'ok', items: Array.from({ length: 12 }, (_, n) => item('tips', n)) },
    { site: 'tips', kind: 'new', status: 'ok', items: Array.from({ length: 12 }, (_, n) => item('tips', n + 12)) },
  ], 'tips', 'new', 20);
  assert.equal(chosen.length, 20);
  assert.equal(chosen[11].url, item('tips', 11).url);
  assert.equal(chosen[12].url, item('tips', 12).url);
});

test('ページ間でBrain記事が重複しても次の候補まで読み、目標数を確保する', () => {
  const firstPage = Array.from({ length: 20 }, (_, n) => item('brain', `page1-${n}`));
  const secondPage = [firstPage[19], ...Array.from({ length: 19 }, (_, n) => item('brain', `page2-${n}`))];
  const thirdPage = [secondPage[18], ...Array.from({ length: 20 }, (_, n) => item('brain', `page3-${n}`))];
  const selected = appendUniqueListings([...firstPage], secondPage, 50);
  appendUniqueListings(selected, thirdPage, 50);
  assert.equal(selected.length, 50);
  assert.equal(new Set(selected.map(value => value.url)).size, 50);
  assert.equal(selected.at(-1).url, item('brain', 'page3-10').url);
});

test('新着の既定上限50件を複数ページから重複なく選び、D1同期でも50件を受け入れる', () => {
  const noteSources = Array.from({ length: 4 }, (_, group) => ({ site: 'note', kind: 'new', status: 'ok',
    items: Array.from({ length: 20 }, (_, n) => item('note', group * 20 + n)) }));
  const noteChosen = chooseListings(noteSources, 'note', 'new', 50);
  assert.equal(noteChosen.length, 50);
  assert.equal(new Set(noteChosen.map(value => value.url)).size, 50);

  const tipsSources = Array.from({ length: 6 }, (_, page) => ({ site: 'tips', kind: 'new', status: 'ok',
    items: Array.from({ length: 10 }, (_, n) => item('tips', page * 9 + n)) }));
  const tipsChosen = chooseListings(tipsSources, 'tips', 'new', 50);
  assert.equal(tipsChosen.length, 50);
  assert.equal(new Set(tipsChosen.map(value => value.url)).size, 50);
  assert.equal(discoveryLimitReached(tipsSources.slice(0, 5), 'tips', 'new', 50), false);
  assert.equal(discoveryLimitReached(tipsSources, 'tips', 'new', 50), true);

  const defaultsTo50 = mergeDiscovery(null, [{ site: 'brain', kind: 'new', status: 'ok',
    items: Array.from({ length: 60 }, (_, n) => item('brain', n)) }], '2026-10-11T23:00:00.000Z');
  assert.equal(defaultsTo50.latest.new.brain.length, 50);
  const snapshot = { version: 1, observedAt: '2026-10-11T23:00:00.000Z',
    new: { brain: Array.from({ length: 50 }, (_, n) => item('brain', n)), note: [], tips: [] },
    popular: { brain: [], note: [], tips: [] }, stale: {}, sources: [] };
  assert.equal(buildDiscoverySync(snapshot).changed, true);
  assert.throws(() => buildDiscoverySync({ ...snapshot, new: { ...snapshot.new,
    brain: Array.from({ length: 51 }, (_, n) => item('brain', n)) } }), /INVALID_DISCOVERY_SNAPSHOT/);
});

test('取得失敗では前回の20件を消さず、古い一覧と明示する', () => {
  const old = Array.from({ length: 20 }, (_, n) => item('tips', n));
  const previous = { latest: { new: { tips: old }, popular: { tips: [] } }, history: {} };
  const state = mergeDiscovery(previous, [{ site: 'tips', kind: 'new', status: 'failed', items: [], error: 'TIMEOUT' }], '2026-10-01T00:00:00Z');
  assert.equal(state.latest.new.tips.length, 20);
  assert.equal(state.latest.stale.tips_new, true);
  assert.equal(state.latest.sources[0].status, 'failed');
});

test('目標件数の到達状況は今回の取得と前回表示分を区別する', () => {
  const old = Array.from({ length: 20 }, (_, n) => item('brain', `old-${n}`));
  const stale = mergeDiscovery({ latest: { new: { brain: old }, popular: { brain: [] } } }, [
    { site: 'brain', kind: 'new', label: 'Brain新着', status: 'failed', items: [] },
  ], '2026-10-12T00:00:00.000Z', { new: 50, popular: 8 });
  assert.equal(stale.latest.new.brain.length, 20, '前回分は表示用に保持する');
  assert.equal(stale.latest.stale.brain_new, true);
  assert.deepEqual(stale.latest.coverage.brain_new, {
    target: 50, selected: 0, reachedTarget: false, status: 'unavailable', failedSources: ['Brain新着'],
  });

  const current = mergeDiscovery(null, [
    { site: 'note', kind: 'new', label: 'note家計管理', status: 'ok', items: Array.from({ length: 50 }, (_, n) => item('note', n)) },
    { site: 'note', kind: 'new', label: 'noteスピリチュアル', status: 'failed', items: [] },
  ], '2026-10-12T00:00:00.000Z', { new: 50, popular: 8 });
  assert.deepEqual(current.latest.coverage.note_new, {
    target: 50, selected: 50, reachedTarget: true, status: 'target_reached_with_source_failure', failedSources: ['noteスピリチュアル'],
  });
});

test('記事ごとの最終取得日時を保存し、取得失敗時も前回日時を保つ', () => {
  const observedAt = '2026-10-01T00:12:00.000Z';
  const article = { ...item('brain', 'timestamped'), observedAt };
  const current = mergeDiscovery(null, [{ site: 'brain', kind: 'new', status: 'ok', items: [article] }], '2026-10-01T00:30:00.000Z');
  assert.equal(current.latest.new.brain[0].lastSeenAt, observedAt);
  assert.equal(current.latest.new.brain[0].firstSeenAt, '2026-10-01T00:30:00.000Z');
  const stale = mergeDiscovery(current, [{ site: 'brain', kind: 'new', status: 'failed', items: [] }], '2026-10-02T00:30:00.000Z');
  assert.equal(stale.latest.new.brain[0].lastSeenAt, observedAt);
});

test('発見した20件は評価前でも同期対象となり、再同期は差分なし', () => {
  const snapshot = { version: 1, observedAt: '2026-10-01T00:00:00Z',
    new: { brain: Array.from({ length: 20 }, (_, n) => item('brain', n)), note: [], tips: [] },
    popular: { brain: [], note: [], tips: [] }, stale: {}, sources: [] };
  const first = buildDiscoverySync(snapshot);
  assert.equal(first.changed, true);
  assert.match(first.sql, /latest_discovery/);
  assert.equal(buildDiscoverySync(snapshot, first.fingerprint).changed, false);
  assert.throws(() => buildDiscoverySync({ ...snapshot, new: { ...snapshot.new,
    brain: [{ ...item('brain', 1), url: 'https://example.org/private' }] } }), /INVALID_DISCOVERY_ITEM/);
});

test('新着は適合ジャンルで間引かず、前日の未処理を持ち越し、公開確認済み評価で完了する', () => {
  const old = item('brain', 'old'), unrelated = { ...item('brain', 'unrelated'), genre: '料理' };
  const previous = { items: [{ ...old, firstSeenAt: '2026-09-30T00:00:00Z', status: 'pending' }] };
  const snapshot = { new: { brain: [unrelated], note: [], tips: [] }, stale: {} };
  const first = refreshEvaluationQueue(previous, snapshot, [], '2026-10-01T00:00:00Z');
  assert.deepEqual(first.items.map(entry => entry.url), [old.url, unrelated.url]);
  assert.equal(queueCounts(first).brain.pending, 2);
  const second = refreshEvaluationQueue(first, snapshot, [{ id: 'finished', article: { site: 'brain', url: old.url },
    source: { scopeStatus: 'verified_public', unreadImageCount: 0 }, evaluatedAt: '2026-10-01T01:00:00Z' }], '2026-10-01T02:00:00Z');
  assert.equal(queueCounts(second).brain.pending, 1);
  assert.equal(second.items.find(entry => entry.url === old.url).reportId, 'finished');
});

test('部分評価・未読画像・ファイル不足は保存済みでも再処理候補に残す', () => {
  const articles = ['partial', 'images', 'missing', 'finished'].map(n => item('brain', n));
  const reports = articles.map((article, i) => ({ id: String(i), article, evaluatedAt: '2026-10-01T01:00:00Z',
    source: { scopeStatus: i === 0 ? 'partial' : 'verified_public', unreadImageCount: i === 1 ? 2 : 0 } }));
  const reportStates = new Map(reports.map((report, i) => [report.id, { report, artifactsComplete: i !== 2 }]));
  const previous = { items: articles.map((a, i) => ({ ...a, firstSeenAt: '2026-10-01T00:00:00Z', status: 'evaluated', reportId: String(i) })) };
  const queue = refreshEvaluationQueue(previous, { new: { brain: articles } }, reports, '2026-10-02T00:00:00Z', { reportStates });
  assert.equal(queueCounts(queue).brain.pending, 3);
  assert.equal(queueCounts(queue).brain.evaluated, 1);
  assert.deepEqual(nextPending(queue).map(entry => entry.reportId), ['0', '1', '2']);
  assert.deepEqual(queue.items.find(entry => entry.reportId === '1').completionReasons, ['PUBLIC_IMAGES_UNCONFIRMED']);
  const complete = structuredClone(reports); complete[0].source.scopeStatus = 'verified_public';
  reportStates.get('0').report = complete[0];
  const refreshed = refreshEvaluationQueue(queue, { new: { brain: articles } }, complete, '2026-10-02T01:00:00Z', { reportStates });
  assert.equal(queueCounts(refreshed).brain.evaluated, 2);
});

test('当夜の部分評価を優先し、過去の部分評価と未保存分も消さず引き継ぐ', () => {
  const current = item('note', 'current'), historical = item('note', 'history'), missing = item('note', 'missing');
  const reports = [current, historical].map((article, i) => ({ id: `r${i}`, article,
    source: { scopeStatus: 'partial', unreadImageCount: null } }));
  const previous = { items: [historical, missing, current].map((article, i) => ({ ...article,
    status: 'evaluated', firstSeenAt: `2026-10-0${i + 1}T00:00:00Z` })) };
  const queue = refreshEvaluationQueue(previous, { new: { note: [current] } }, reports, '2026-10-04T00:00:00Z');
  assert.deepEqual(nextPending(queue).map(entry => entry.url), [current.url, missing.url, historical.url]);
});

test('利用者の不要判断・根拠付き対象外は過去の部分評価で取り消さない', () => {
  const article = item('tips', 'dismissed');
  for (const status of ['dismissed', 'ineligible']) {
    const queue = refreshEvaluationQueue({ items: [{ ...article, status, firstSeenAt: '2026-10-01T00:00:00Z' }] },
      { new: { tips: [article] } }, [{ id: 'partial', article, source: { scopeStatus: 'partial' } }], '2026-10-02T00:00:00Z');
    assert.equal(queue.items[0].status, status);
    assert.equal(nextPending(queue).length, 0);
  }
});

test('HTTP 404とコピー防止だけを対象外理由にし、旧失敗記録も移行する', () => {
  const cases = [
    ['STAGE:HTTP_404', 'deleted'],
    ['STAGE:COPY_GUARD_SUSPECTED', 'copy_guard_suspected'],
  ];
  for (const [evidence, reason] of cases) {
    const article = item('tips', evidence);
    const previous = { items: [{ ...article, status: 'pending', firstSeenAt: '2026-10-02T00:00:00Z',
      processingBlocker: { source: 'execution_error', evidence, status: 'OPEN', observedAt: '2026-10-02T01:00:00Z', retryAfter: '2026-10-03T00:00:00Z' } }] };
    const queue = refreshEvaluationQueue(previous, { new: { tips: [article] } }, [], '2026-10-04T00:00:00Z');
    assert.equal(queue.items[0].status, 'ineligible');
    assert.equal(queue.items[0].ineligibleReason, reason);
    assert.equal(queue.items[0].processingBlocker.status, 'RESOLVED');
    assert.equal(queue.items[0].processingBlocker.retryAfter, undefined);
    assert.equal(nextPending(queue).length, 0);
  }
  assert.throws(() => markArticleIneligible(item('brain', 'invalid'), 'other_reason', '2026-10-02T00:00:00Z'), /INVALID_INELIGIBLE_REASON/);
});

test('タイトル確認で保留した候補と不要判断は、毎日の更新でも状態を保つ', () => {
  const review = { ...item('brain', 'review'), priceJPY: 980, firstSeenAt: '2026-10-02T00:00:00Z', status: 'needs_review', reviewReason: '投資テーマの記載がなく美容商品に見える' };
  const secondReview = { ...item('tips', 'review'), firstSeenAt: '2026-10-02T00:01:00Z', status: 'needs_review', reviewReason: 'X運用との関係をタイトルで判断できない' };
  const dismissed = { ...item('tips', 'dismissed'), firstSeenAt: '2026-10-02T00:02:00Z', status: 'dismissed', userDecision: 'unneeded' };
  const pending = { ...item('note', 'pending'), firstSeenAt: '2026-10-02T00:03:00Z', status: 'pending' };
  const snapshot = { new: { brain: [review], note: [pending], tips: [secondReview, dismissed] }, stale: {} };
  const queue = refreshEvaluationQueue({ items: [review, secondReview, dismissed, pending] }, snapshot, [], '2026-10-02T00:00:00Z');
  assert.deepEqual(queue.items.map(entry => entry.status), ['pending', 'needs_review', 'needs_review', 'dismissed']);
  const view = queueView(queue, snapshot);
  assert.equal(view.pending, 1);
  assert.equal(view.needsReview, 2);
  assert.equal(view.reviewItems[0].reason, review.reviewReason);
  assert.equal(view.reviewItems[0].priceJPY, 980);
  assert.equal(view.reviewItems[0].lastListedAt, '2026-10-02T00:00:00Z');
  applyReviewDecision(queue, review.url, 'needed', '2026-10-02T01:00:00Z');
  applyReviewDecision(queue, secondReview.url, 'unneeded', '2026-10-02T01:01:00Z');
  assert.equal(queueCounts(queue).brain.pending, 1);
  assert.equal(queueCounts(queue).tips.dismissed, 2);
});

test('取得失敗した古い一覧は新規キューへ追加しない', () => {
  const snapshot = { new: { brain: [item('brain', 1)], note: [], tips: [] }, stale: { brain_new: true } };
  assert.equal(refreshEvaluationQueue(null, snapshot, [], '2026-10-01T00:00:00Z').items.length, 0);
});

test('次の評価URLは3サイトを交互に出し、古い未評価から進める', () => {
  const queue = { items: [item('brain', 1), item('brain', 2), item('note', 1), item('tips', 1)]
    .map((value, index) => ({ ...value, status: 'pending', firstSeenAt: `2026-10-0${index + 1}T00:00:00Z` })) };
  assert.deepEqual(nextPending(queue, 4).map(value => value.site), ['brain', 'note', 'tips', 'brain']);
});

test('媒体をまたいで今回の新着、持ち越し新着、人気の順に選び、翌日も来歴を失わない', () => {
  const popular = item('brain', 'popular'), current = item('note', 'today'), carry = item('tips', 'yesterday');
  const previous = { items: [{ ...carry, status: 'pending', firstSeenAt: '2026-10-01T00:00:00Z' }] };
  const today = { new: { note: [current] }, popular: { brain: [popular] } };
  const queue = refreshEvaluationQueue(previous, today, [], '2026-10-16T14:00:00Z', {
    batches: [{ new: { tips: [carry] } }],
  });
  assert.deepEqual(nextPending(queue).map(entry => entry.url), [current.url, carry.url, popular.url]);
  const tomorrow = refreshEvaluationQueue(queue, { new: {} }, [], '2026-10-17T14:00:00Z');
  const remaining = nextPending(tomorrow);
  assert.ok(remaining.slice(0, 2).every(entry => entry.seenAsNew));
  assert.equal(remaining.at(-1).url, popular.url);
  assert.equal(tomorrow.items.find(entry => entry.url === current.url).seenAsNew, true);
});

test('アプリには新着の評価待ち・対象外だけを送り、持ち越し総数も示す', () => {
  const first = item('brain', 1), second = item('brain', 2), old = item('tips', 'old');
  const queue = { items: [
    { ...first, status: 'pending' }, { ...second, status: 'ineligible', ineligibleReason: 'free' },
    { ...old, status: 'pending' },
  ] };
  const view = queueView(queue, { new: { brain: [first, second], note: [], tips: [] } });
  assert.equal(view.pending, 2);
  assert.deepEqual(view.current[second.url], { status: 'ineligible', reason: 'free' });
  assert.equal(view.current[old.url], undefined);
});
