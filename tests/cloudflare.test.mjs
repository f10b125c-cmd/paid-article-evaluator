import test from 'node:test';
import assert from 'node:assert/strict';
import { handleCloudflareRequest, verifyAccess } from '../src/cloudflare/worker.mjs';
import { buildSyncBatch, syncRecordPayload } from '../src/cloudflare/sync-sql.mjs';

const report = {
  formatVersion: 'codex-report-4', warnings: [{ code: 'FABRICATED_LIVED_EXPERIENCE', evidence: '実体験ではない架空プロフィールを本人の経験として語るよう指示している。' }],
  id: 'note-fixture', article: { site: 'note', title: "読者の'悩み", url: 'https://note.com/example/n/sample', author: '例示' },
  evaluatedAt: '2026-09-19T10:00:00.000Z', summary: '公開部分だけの例',
  scores: { Q: { score: 75 }, F: { score: 50 }, M: { score: 60 }, T: { score: 65, coverage: 1 } },
  decision: { recommendation: 'hold', certainty: 'low', reasons: ['SCORE_BELOW_BUY'] },
  source: { priceJPY: 980 }, projectSettingsVersion: 5,
  axes: { Q: {}, F: {}, M: {}, T: {} },
};
const record = { report, evaluationMarkdown: `元記事URL：${report.article.url}\n#### Q1 説明：3/4点\n具体的な評価`, writingNoteMarkdown: '執筆の参考' };
const discovery = { version: 1, observedAt: '2026-10-01T00:00:00Z',
  new: { brain: Array.from({ length: 20 }, (_, n) => ({ site: 'brain', title: `新着記事${n}`, genre: 'SNS',
    url: `https://brain-market.com/u/writer/a/${n}` })), note: [], tips: [] },
  popular: { brain: [], note: [], tips: [] }, stale: {}, sources: [] };
const request = (path = '/') => new Request(`https://article-evaluator-private.example.workers.dev${path}`);
const validEnv = { ALLOWED_EMAIL: 'person@example.com' };
const db = {
  prepare(sql) {
    return {
      bind() { return this; },
      async all() { assert.match(sql, /SELECT summary_json/); return { results: [{ summary_json: JSON.stringify({ id: report.id, article: report.article }) }] }; },
      async first() {
        if (sql.includes('latest_discovery')) return { value: JSON.stringify(discovery) };
        if (sql.includes('app_meta')) return { value: '5' };
        if (sql.includes('evaluation_md')) return { content: record.evaluationMarkdown };
        if (sql.includes('writing_note_md')) return { content: record.writingNoteMarkdown };
        return { content: JSON.stringify(report) };
      },
    };
  },
};
const assets = { fetch: async () => new Response('<h1>記事評価</h1>', { headers: { 'Content-Type': 'text/html' } }) };

test('Access認証がない場合、偽のヘッダーを付けても静的画面と評価APIを閉じる', async () => {
  assert.equal((await handleCloudflareRequest(request(), {}, {}, async () => true)).status, 503);
  assert.equal((await handleCloudflareRequest(request('/api/reports'), { ...validEnv, DB: db, ASSETS: assets }, {})).status, 403);
  assert.equal(await verifyAccess(request(), validEnv, {}), false);
  assert.equal(await verifyAccess(new Request(request(), { headers: { 'Cf-Access-Jwt-Assertion': 'forged' } }), validEnv, {}), false);
  assert.equal(await verifyAccess(request(), validEnv, { access: { getIdentity: async () => ({ email: 'person@example.com' }) } }), true);
  assert.equal(await verifyAccess(request(), validEnv, { access: { getIdentity: async () => ({ email: 'other@example.com' }) } }), false);
});

test('ログイン前にアイコンだけを配信し、評価画面とデータは保護する', async () => {
  const env = { ...validEnv, DB: db, ASSETS: assets };
  const icon = await handleCloudflareRequest(request('/favicon.svg'), env, {});
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('cache-control'), 'no-store');
  assert.equal((await handleCloudflareRequest(request('/app.mjs'), env, {})).status, 403);
  assert.equal((await handleCloudflareRequest(request('/api/reports'), env, {})).status, 403);
  assert.equal((await handleCloudflareRequest(request('/api/discovery'), env, {})).status, 403);
});

test('認証済みなら一覧・詳細・mdを返し、URL以外のパスを評価IDに使わせない', async () => {
  const env = { ...validEnv, DB: db, ASSETS: assets }, allow = async () => true;
  const list = await handleCloudflareRequest(request('/api/reports'), env, {}, allow);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).currentProjectSettingsVersion, 5);
  const candidates = await handleCloudflareRequest(request('/api/discovery'), env, {}, allow);
  assert.equal(candidates.status, 200);
  assert.equal((await candidates.json()).new.brain.length, 20);
  const detail = await handleCloudflareRequest(request('/api/reports/note-fixture'), env, {}, allow);
  assert.equal((await detail.json()).article.url, report.article.url);
  const markdown = await handleCloudflareRequest(request('/api/reports/note-fixture/evaluation'), env, {}, allow);
  assert.equal(markdown.headers.get('content-type'), 'text/markdown; charset=utf-8');
  const shownMarkdown = await markdown.text();
  assert.match(shownMarkdown, /元記事URL/);
  assert.match(shownMarkdown, /#### Q1 説明：3\.8\/5点/);
  assert.equal((await handleCloudflareRequest(request('/api/reports/%2e%2e%2fsecret'), env, {}, allow)).status, 404);
  const home = await handleCloudflareRequest(request(), env, {}, allow);
  assert.equal(home.status, 200); assert.equal(home.headers.get('cache-control'), 'no-store');
});

test('保留ボックスの判断は同一オリジンだけ受け付け、次回同期用にD1へ保存する', async () => {
  const url = 'https://brain-market.com/u/writer/a/review';
  const snapshot = structuredClone(discovery);
  snapshot.queue = { pending: 0, needsReview: 1, evaluated: 0, dismissed: 0,
    current: { [url]: { status: 'needs_review' } },
    reviewItems: [{ site: 'brain', url, title: 'タイトルから分野を判断できない記事', genre: '未分類',
      firstSeenAt: '2026-10-02T00:00:00Z', reason: '現在の発信テーマと関係をタイトルだけでは確認できない' }] };
  const makeDb = () => {
    const values = new Map([['latest_discovery', JSON.stringify(snapshot)]]);
    return { values,
      prepare(sql) {
        return { sql, params: [], bind(...params) { this.params = params; return this; },
          async first() { return values.has('latest_discovery') && sql.includes('latest_discovery') ? { value: values.get('latest_discovery') }
            : sql.includes('review_decisions') && values.has('review_decisions') ? { value: values.get('review_decisions') } : null; } };
      },
      async batch(statements) {
        for (const statement of statements) {
          const key = statement.sql.includes('latest_discovery') ? 'latest_discovery' : 'review_decisions';
          values.set(key, statement.params[0]);
        }
      },
    };
  };
  const dbNeeded = makeDb(), env = { ...validEnv, DB: dbNeeded, ASSETS: assets }, allow = async () => true;
  const wrongOrigin = await handleCloudflareRequest(new Request(request('/api/discovery/decision'), {
    method: 'POST', headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, decision: 'needed' }),
  }), env, {}, allow);
  assert.equal(wrongOrigin.status, 403);
  assert.equal(dbNeeded.values.has('review_decisions'), false);

  const needed = await handleCloudflareRequest(new Request(request('/api/discovery/decision'), {
    method: 'POST', headers: { Origin: 'https://article-evaluator-private.example.workers.dev', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, decision: 'needed' }),
  }), env, {}, allow);
  assert.equal(needed.status, 200);
  const neededBody = await needed.json();
  assert.equal(neededBody.queue.pending, 1);
  assert.equal(neededBody.queue.needsReview, 0);
  assert.equal(neededBody.queue.current[url].status, 'pending');
  assert.equal(JSON.parse(dbNeeded.values.get('review_decisions'))[url].decision, 'needed');

  const dbUnneeded = makeDb(), envUnneeded = { ...validEnv, DB: dbUnneeded, ASSETS: assets };
  const unneeded = await handleCloudflareRequest(new Request(request('/api/discovery/decision'), {
    method: 'POST', headers: { Origin: 'https://article-evaluator-private.example.workers.dev', 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, decision: 'unneeded' }),
  }), envUnneeded, {}, allow);
  assert.equal(unneeded.status, 200);
  const unneededBody = await unneeded.json();
  assert.equal(unneededBody.queue.dismissed, 1);
  assert.equal(unneededBody.queue.current[url].status, 'dismissed');
  assert.equal(JSON.parse(dbUnneeded.values.get('review_decisions'))[url].decision, 'unneeded');
});

test('お気に入りは認証済みの同一オリジン操作だけでD1へ保存する', async () => {
  const articleUrl = report.article.url;
  const makeFavoritesDb = () => {
    const values = new Map();
    return { values, prepare(sql) {
      return { sql, params: [], bind(...params) { this.params = params; return this; },
        async first() { return sql.includes("key = 'favorites'") && values.has('favorites') ? { value: values.get('favorites') } : null; },
        async run() { if (sql.includes("key, value) VALUES ('favorites'")) values.set('favorites', this.params[0]); return { success: true }; } };
    } };
  };
  const favoritesDb = makeFavoritesDb(), env = { ...validEnv, DB: favoritesDb, ASSETS: assets }, allow = async () => true;
  const read = await handleCloudflareRequest(request('/api/favorites'), env, {}, allow);
  assert.deepEqual((await read.json()).favorites, []);
  const post = (body, origin = new URL(request().url).origin) => handleCloudflareRequest(new Request(request('/api/favorites'), {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), env, {}, allow);
  assert.equal((await post({ url: articleUrl, favorite: true }, 'https://attacker.example')).status, 403);
  assert.equal((await post({ url: 'https://example.com/private', favorite: true })).status, 400);
  const saved = await post({ url: articleUrl, favorite: true });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).favorites, [articleUrl]);
  const listed = await handleCloudflareRequest(request('/api/favorites'), env, {}, allow);
  assert.deepEqual((await listed.json()).favorites, [articleUrl]);
  assert.deepEqual(JSON.parse(favoritesDb.values.get('favorites')), [articleUrl]);
});

test('アプリ内ログインはメールとコードを照合し、署名済みCookieだけを通す', async () => {
  const env = { ...validEnv, DB: db, ASSETS: assets, APP_ACCESS_CODE: 'test-code', SESSION_SECRET: 'test-session-secret' };
  const loginPage = await handleCloudflareRequest(request(), env, {});
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /アクセスコード/);
  const invalid = await handleCloudflareRequest(new Request(request('/login'), {
    method: 'POST', body: new URLSearchParams({ email: 'person@example.com', code: 'wrong' }),
  }), env, {});
  assert.equal(invalid.status, 200);
  const login = await handleCloudflareRequest(new Request(request('/login'), {
    method: 'POST', body: new URLSearchParams({ email: 'person@example.com', code: 'test-code' }),
  }), env, {});
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const list = await handleCloudflareRequest(new Request(request('/api/reports'), { headers: { Cookie: cookie } }), env, {});
  assert.equal(list.status, 200);
});

test('同期SQLは記事中の引用符を安全に保持し、再実行では同じ評価を送らない', () => {
  const initial = buildSyncBatch([record], 5);
  assert.equal(initial.changedReports, 1);
  assert.match(initial.sql, /読者の''悩み/);
  assert.match(initial.sql, /project_settings_version/);
  const payload = syncRecordPayload({ report, evaluationMarkdown: record.evaluationMarkdown, writingNoteMarkdown: record.writingNoteMarkdown });
  assert.equal(JSON.parse(payload.summaryJson).scores.T.score, 65);
  assert.equal(JSON.parse(payload.summaryJson).warnings[0].code, 'FABRICATED_LIVED_EXPERIENCE');
  assert.equal(JSON.parse(payload.reportJson).axes.T === undefined, false);
  const repeated = buildSyncBatch([record], 5, initial.manifest);
  assert.equal(repeated.changedReports, 0); assert.equal(repeated.sql, '');
  const changed = buildSyncBatch([{ ...record, writingNoteMarkdown: '追記した執筆の参考' }], 5, initial.manifest);
  assert.equal(changed.changedReports, 1);
  assert.throws(() => buildSyncBatch([record, record], 5), /DUPLICATE_SYNC_RECORD/);
});

test('指定日の一覧を返し、未取得日や不正な日付を最新一覧へすり替えない', async () => {
  const dated = { ...discovery, batchDate: '2026-10-15' };
  const datesDb = { prepare(sql) { return { key: '', bind(key) { this.key = key; return this; },
    async first() { return this.key === 'discovery:2026-10-15' ? { value: JSON.stringify(dated) } : null; } }; } };
  const env = { ...validEnv, DB: datesDb, ASSETS: assets }, allow = async () => true;
  const existing = await handleCloudflareRequest(request('/api/discovery?date=2026-10-15'), env, {}, allow);
  assert.equal((await existing.json()).batchDate, '2026-10-15');
  const missing = await handleCloudflareRequest(request('/api/discovery?date=2026-10-14'), env, {}, allow);
  const value = await missing.json(); assert.equal(value.observedAt, null); assert.equal(value.new.brain.length, 0);
  assert.equal((await handleCloudflareRequest(request('/api/discovery?date=2026-02-30'), env, {}, allow)).status, 400);
  assert.equal((await handleCloudflareRequest(request('/api/discovery?date=bad'), env, {}, allow)).status, 400);
});
