import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalArticleUrl } from '../src/discovery/model.mjs';
import { evaluationCompletion } from '../src/reports/completion.mjs';
import { listReports, loadReportStates } from '../src/reports/report-store.mjs';
import { readBatch, dueBatchDate } from '../src/operations/batches.mjs';

const sites = { brain: 'Brain', note: 'note', tips: 'Tips' };
const targets = { new: 50, popular: 8 };
const kinds = { new: '新着', popular: '人気' };

function holdingReason(entry, saved, url) {
  const blocker = entry?.processingBlocker;
  const blockerTypes = {
    token_limit: ['トークン上限（実行エラー確認済み）', '上限の種類と再開条件を確認し、同じタスクから再開', 'execution_error'],
    usage_limit: ['利用枠上限（実行エラー確認済み）', '記録された利用枠の回復後に同じタスクから再開', 'execution_error'],
    runtime_limit: ['実行枠の終了（エラー確認済み）', '保存した位置から次の起動で再開', 'execution_error'],
    pipeline_error: ['スクリプト処理の技術的保留', '記録された工程とエラーを確認し、次の毎時起動で再試行', 'execution_error'],
    authentication: ['認証エラー', '実行用の認証を確認し、次の毎時起動で再試行', 'execution_error'],
    model_unavailable: ['指定モデルを利用できない', 'Lunaの利用可否とCLI設定を確認', 'execution_error'],
    approval_required: ['承認待ち（対象操作の記録あり）', '必要な承認と操作を具体的に報告し、他の記事を継続', 'approval_request'],
  };
  const known = blockerTypes[blocker?.code];
  if (known && blocker.status === 'OPEN' && blocker.source === known[2]
    && typeof blocker.evidence === 'string' && blocker.evidence.trim()
    && typeof blocker.observedAt === 'string' && blocker.observedAt.trim()
    && Number.isFinite(new Date(blocker.observedAt).getTime()))
    return { key: blocker.code, label: known[0], next: known[1], at: blocker.observedAt,
      codes: [...(/^[A-Z][A-Z0-9_]+:[A-Z][A-Z0-9_]+$/.test(blocker.evidence) ? [blocker.evidence] : []),
        ...(typeof blocker.readerStage === 'string' && /^[a-z_]{1,40}$/.test(blocker.readerStage) ? [blocker.readerStage] : [])] };
  const report = saved?.report;
  if (saved?.revisionInProgress)
    return { key: 'revision', label: '評価の完成版への更新中（要確定確認）', next: '更新処理と旧版退避を確認し、確定後に再集計' };
  if (report && (report.article?.url !== url || report.article?.site !== entry?.site))
    return { key: 'report_mismatch', label: '保存評価と記事URLが不一致', next: '正しい記事の評価ファイルを確認' };
  if (report && !saved.artifactsComplete)
    return { key: 'missing_files', label: '評価ファイル不足', next: '不足する評価・執筆ノートを保存' };
  if (report?.source?.unreadImageCount > 0)
    return { key: 'unread_images', label: '画像未確認', next: '公開範囲の未読画像を確認' };
  if (report)
    return { key: 'partial', label: '公開範囲の確認不足（部分評価）', next: '未確認の無料本文・購入境界を確認' };
  const failure = entry?.lastReadFailure;
  if (failure) {
    const latest = String(failure.reason ?? '').trim().split('\n').at(-1) ?? '';
    const codes = [...new Set((latest.match(/HTTP_[0-9]{3}|BROWSER_LAUNCH_FAILED|DNS_RESOLUTION_FAILED|NETWORK_FAILED|PUBLIC_READ_FAILED|BODY_OR_BOUNDARY_UNCONFIRMED|COPY_GUARD_SUSPECTED|TIMEOUT/gi) ?? [])
      .map(value => value.toUpperCase()))];
    if (/webview.*(?:attach|timeout)|timed out|タイムアウト/i.test(latest)) codes.push('ブラウザー接続タイムアウト');
    return { key: 'read_failed', label: '取得失敗（原因未特定）', next: '失敗経路を再確認し別の公開経路も試す',
      attempts: Number.isInteger(failure.attemptCount) ? failure.attemptCount : 0, at: failure.at, codes };
  }
  return { key: 'pending', label: '評価待ち（遅延原因の記録なし）', next: '実行状態を確認して評価を再開' };
}

function summarizeReasons(entries, reportStates) {
  const groups = new Map();
  for (const entry of entries) {
    const reason = holdingReason(entry, reportStates.get(entry?.reportId), entry.url);
    const group = groups.get(reason.key) ?? { ...reason, count: 0, repeated: 0, maxAttempts: 0, codes: [] };
    group.count++;
    if (reason.attempts >= 2) group.repeated++;
    group.maxAttempts = Math.max(group.maxAttempts, reason.attempts ?? 0);
    if (Number.isFinite(new Date(reason.at).getTime())
      && (!group.at || new Date(reason.at) > new Date(group.at))) group.at = reason.at;
    group.codes = [...new Set([...group.codes, ...(reason.codes ?? [])])];
    groups.set(reason.key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function summarizeDeferredRetries(queue, now) {
  const groups = new Map(), nowMs = new Date(now).getTime();
  for (const entry of queue.items ?? []) {
    const blocker = entry.processingBlocker;
    const retryAt = Date.parse(blocker?.retryAfter);
    if (!['pending', 'needs_review'].includes(entry.status) || blocker?.status !== 'OPEN'
      || !Number.isSafeInteger(blocker.failureCount) || blocker.failureCount < 2 || !Number.isFinite(retryAt) || retryAt <= nowMs) continue;
    const reason = /^[A-Z][A-Z0-9_]+:[A-Z][A-Z0-9_]+$/.test(blocker.evidence ?? '') ? blocker.evidence : '原因未記録';
    const group = groups.get(reason) ?? { reason, count: 0, nextAt: blocker.retryAfter };
    group.count++; if (retryAt < Date.parse(group.nextAt)) group.nextAt = blocker.retryAfter;
    groups.set(reason, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function summarizeRequiredFixes(queue) {
  const groups = new Map();
  for (const entry of queue.items ?? []) {
    const blocker = entry.processingBlocker;
    if (!['pending', 'needs_review'].includes(entry.status) || blocker?.status !== 'NEEDS_FIX'
      || !/^(?:STAGE|EVALUATE|RUN):[A-Z][A-Z0-9_]+$/.test(blocker.evidence ?? '')) continue;
    const group = groups.get(blocker.evidence) ?? { reason: blocker.evidence, count: 0, articles: [] };
    group.count++;
    group.articles.push({ url: entry.url, failureCount: blocker.failureCount,
      observedAt: blocker.observedAt, ...(blocker.readerStage ? { readerStage: blocker.readerStage } : {}) });
    groups.set(blocker.evidence, group);
  }
  return [...groups.values()].map(group => ({ ...group, articles: group.articles
    .sort((a, b) => (b.failureCount ?? 0) - (a.failureCount ?? 0)
      || String(b.observedAt ?? '').localeCompare(String(a.observedAt ?? '')) || a.url.localeCompare(b.url)).slice(0, 5) }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

// 毎朝の「保留」は処理未完了を指す。購入判定のholdとは別に集計する。
export function buildMorningStatus({ discovery, queue, reportStates = new Map(), now = new Date() }) {
  const byUrl = new Map((queue.items ?? []).map(item => [item.url, item]));
  const rows = {}, warnings = [], allCurrent = new Set(), heldBySite = {};
  let overlap = 0;
  for (const [site, label] of Object.entries(sites)) {
    rows[site] = {};
    heldBySite[site] = new Map();
    const siteUrls = new Set();
    for (const [kind, target] of Object.entries(targets)) {
      const key = `${site}_${kind}`;
      const sources = (discovery.sources ?? []).filter(source => source.site === site && source.kind === kind);
      const current = !discovery.stale?.[key]
        && discovery.coverage?.[key]?.status !== 'unavailable'
        && discovery.coverage?.[key]?.status !== 'disabled'
        && sources.some(source => source.status === 'ok');
      if (!current) {
        rows[site][kind] = { target, acquired: null, evaluated: null, held: null, excluded: 0 };
        warnings.push(`${label} ${kinds[kind]}：今回の取得未確認（前回分は集計しない）`);
        continue;
      }
      const urls = [...new Set((discovery[kind]?.[site] ?? [])
        .map(item => canonicalArticleUrl(site, item.url)).filter(Boolean))];
      let evaluated = 0, excluded = 0;
      for (const url of urls) {
        allCurrent.add(url);
        if (siteUrls.has(url)) overlap++;
        siteUrls.add(url);
        const entry = byUrl.get(url);
        const saved = reportStates.get(entry?.reportId);
        const report = saved?.report;
        if (saved?.artifactsComplete && report?.article?.site === site && report.article.url === url
          && evaluationCompletion(report, saved).complete) {
          evaluated++;
        } else if (['ineligible', 'dismissed'].includes(entry?.status)) {
          excluded++;
        } else {
          heldBySite[site].set(url, entry ?? { site, url, status: 'pending' });
        }
      }
      rows[site][kind] = { target, acquired: urls.length, evaluated, excluded, held: urls.length - evaluated - excluded };
      if (urls.length < target) warnings.push(`${label} ${kinds[kind]}：取得${urls.length}/${target}件`);
      for (const source of sources.filter(source => source.status === 'failed'))
        warnings.push(`${source.label ?? `${label} ${kinds[kind]}`}：${source.error ?? '取得失敗'}`);
    }
  }
  const carryover = Object.fromEntries(Object.keys(sites).map(site => [site,
    (queue.items ?? []).filter(item => item.site === site && ['pending', 'needs_review'].includes(item.status)
      && !allCurrent.has(item.url)).length]));
  const holdReasons = Object.fromEntries(Object.keys(sites).map(site => [site,
    summarizeReasons(heldBySite[site].values(), reportStates)]));
  const carryoverReasons = Object.fromEntries(Object.keys(sites).map(site => [site,
    summarizeReasons((queue.items ?? []).filter(item => item.site === site && ['pending', 'needs_review'].includes(item.status)
      && !allCurrent.has(item.url)), reportStates)]));
  return { collectedAt: discovery.observedAt, observedAt: new Date(now).toISOString(), rows, warnings, overlap, carryover,
    holdReasons, carryoverReasons, deferredRetries: summarizeDeferredRetries(queue, now), requiredFixes: summarizeRequiredFixes(queue) };
}

function jst(value) {
  if (!value || !Number.isFinite(new Date(value).getTime())) return '日時未確認';
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}

function reasonText(reasons) {
  return reasons.map(reason => {
    const detail = [];
    if (reason.repeated) detail.push(`うち再試行済み${reason.repeated}件・記録最大${reason.maxAttempts}回`);
    if (reason.codes?.length) detail.push(reason.codes.slice(0, 2).join('／'));
    if (reason.at && Number.isFinite(new Date(reason.at).getTime())) detail.push(`最終確認${jst(reason.at)} JST`);
    return `${reason.label}${reason.count}件${detail.length ? `［${detail.join('、')}］` : ''}`;
  }).join('／');
}

function nextText(reasons) {
  return [...new Set(reasons.map(reason => reason.next))].join('。');
}

export function formatMorningStatus(status) {
  const text = [`対象：${jst(status.collectedAt)}取得分（集計：${jst(status.observedAt)} JST）`];
  for (const [heading, field] of [['取得成功', 'acquired'], ['評価成功', 'evaluated'], ['保留', 'held']]) {
    text.push('', heading, '');
    let number = 0;
    for (const [site, label] of Object.entries(sites)) {
      const parts = Object.entries(kinds).map(([kind, name]) => {
        const row = status.rows[site][kind];
        return row[field] === null ? `${name}：${field === 'acquired' ? '取得失敗・未確認' : '集計不可'}`
          : `${name}${row[field]}/${row.target}件`;
      });
      text.push(`${++number}. ${label}：${parts.join('・')}${field === 'held' ? '  ' : ''}`);
      if (field === 'held') {
        const reasons = status.holdReasons[site];
        if (reasons.length) text.push(`   理由（重複除外）：${reasonText(reasons)}  `, `   次の対応：${nextText(reasons)}`);
        if (Object.values(status.rows[site]).some(row => row.held === null))
          text.push('   理由：一覧取得が失敗・未確認のため集計不可。次の対応：公開一覧の取得を再試行。');
      }
    }
  }
  const excluded = Object.entries(sites).filter(([site]) => Object.values(status.rows[site]).some(row => row.excluded > 0));
  if (excluded.length) text.push('', '対象外（評価成功・保留に含めない）：' + excluded.map(([site, label]) =>
    `${label} 新着${status.rows[site].new.excluded}件・人気${status.rows[site].popular.excluded}件`).join('／'));
  if (Object.values(status.carryover).some(count => count > 0))
    text.push('', '別日の持ち越し未評価：' + Object.entries(sites).map(([site, label]) => `${label} ${status.carryover[site]}件`).join('／'), '');
  for (const [site, label] of Object.entries(sites))
    if (status.carryoverReasons[site].length)
      text.push(`- ${label}の持ち越し理由：${reasonText(status.carryoverReasons[site])}。次の対応：${nextText(status.carryoverReasons[site])}`);
  if (status.deferredRetries?.length) {
    const total = status.deferredRetries.reduce((sum, group) => sum + group.count, 0);
    text.push('', `同じ理由で後回し・自動再挑戦待ち：${total}件（${status.deferredRetries.map(group => `${group.reason} ${group.count}件`).join('／')}）`,
      `次回再挑戦：${jst(status.deferredRetries.map(group => group.nextAt).sort()[0])} JST以降`);
  }
  if (status.requiredFixes?.length) {
    text.push('', '要修正（評価待ちに残り、対象外ではありません）：');
    for (const group of status.requiredFixes) {
      text.push(`- ${group.reason}：${group.count}件`);
      for (const article of group.articles) {
        const details = [`失敗${article.failureCount}回`, `最終失敗${jst(article.observedAt)} JST`];
        if (article.readerStage) details.push(`読取段階${article.readerStage}`);
        text.push(`  - ${article.url}｜${details.join('｜')}`);
      }
      if (group.count > group.articles.length) text.push(`  - 他${group.count - group.articles.length}件`);
    }
  }
  if (status.overlap) text.push('', `新着・人気の重複${status.overlap}件は両枠に計上（評価はURLごとに1回）。`);
  if (status.warnings.length) text.push('', '要確認：', ...status.warnings.map(warning => `- ${warning}`));
  return text.join('\n') + '\n';
}

async function main() {
  const root = resolve('.app-data');
  const state = JSON.parse(await readFile(resolve(root, 'discovery/state.json'), 'utf8'));
  const queue = JSON.parse(await readFile(resolve(root, 'discovery/evaluation-queue.json'), 'utf8'));
  if (!state.latest) throw new Error('DISCOVERY_SNAPSHOT_MISSING');
  const date = process.argv.find(arg => arg.startsWith('--batch-date='))?.slice('--batch-date='.length) ?? dueBatchDate();
  const snapshot = await readBatch(date, root) ?? (dueBatchDate(state.latest.observedAt) === date ? state.latest : null);
  if (!snapshot) throw new Error('REQUESTED_BATCH_NOT_COLLECTED');
  // 持ち越しにも保存済み部分評価があるため、当夜の一覧だけに絞らない。
  const reportStates = await loadReportStates(await listReports(root), root);
  console.log(formatMorningStatus(buildMorningStatus({ discovery: snapshot, queue, reportStates })).trimEnd());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error => { console.error(`朝の集計に失敗しました：${error.message}`); process.exitCode = 1; });
