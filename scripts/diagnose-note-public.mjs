// Anonymous public-page diagnostics. Never print URLs, response bodies or credentials.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadPlaywright } from './load-playwright.mjs';
import { publicReaderRequestAllowed } from '../src/acquisition/request-policy.mjs';

const runtime = '.codex-runtime/pipeline';
let run = JSON.parse(await readFile(join(runtime, 'latest-run.json'), 'utf8'));
const hasNoteFailures = record => record.articles?.some(a => a.site === 'note' && a.failure?.step === 'STAGE');
if (!hasNoteFailures(run)) {
  const directory = join(runtime, 'runs');
  const files = await Promise.all((await readdir(directory)).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))
    .map(async name => ({ name, time: (await stat(join(directory, name))).mtimeMs })));
  for (const file of files.sort((a, b) => b.time - a.time).slice(0, 30)) {
    const candidate = JSON.parse(await readFile(join(directory, file.name), 'utf8'));
    if (hasNoteFailures(candidate)) { run = candidate; break; }
  }
}
const verifyReader = process.argv.includes('--verify-reader');
const urls = [...new Set(run.articles.filter(a => a.site === 'note' && a.failure?.step === 'STAGE')
  .map(a => a.url))].slice(0, 3);
if (!urls.length) throw new Error('NO_NOTE_STAGE_FAILURES');
if (verifyReader) {
  const execute = promisify(execFile);
  for (const [index, url] of urls.entries()) {
    let stdout = '', stderr = '';
    try {
      ({ stdout, stderr } = await execute(process.execPath, ['scripts/read-public-candidate.mjs', 'note', url],
        { timeout: 240000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }));
    } catch (error) { stdout = error.stdout ?? ''; stderr = error.stderr ?? ''; }
    let result; try { result = JSON.parse((stdout.trim() || stderr.trim()).split('\n').at(-1)); } catch { /* no result */ }
    console.log(JSON.stringify({ sample: index + 1, status: result?.status ?? 'failed',
      code: result?.code ?? null, coverage: result?.coverage ?? null, blocks: result?.blocks?.length ?? 0,
      images: result?.imageCount ?? 0, boundaryConfirmed: Boolean(result?.evidence?.boundary) }));
  }
  process.exit(0);
}
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ headless: true, timeout: 25000 });
const hash = value => createHash('sha256').update(value).digest('hex');
try {
  for (const [index, url] of urls.entries()) {
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage(), posts = [], responses = [];
    await context.route('**/*', async route => {
      const req = route.request();
      const allowed = publicReaderRequestAllowed({ url: req.url(), method: req.method(), body: req.postData(),
        mainNavigation: req.isNavigationRequest() && req.frame() === page.mainFrame() }, url, [],
      { freshAnonymousContext: true });
      if (req.method() === 'POST') {
        const endpoint = req.url() === 'https://note.com/api/v3/graphql/auth' ? 'auth'
          : req.url() === 'https://graphql.note.com/graphql' ? 'graphql' : 'other';
        let doc; try { doc = JSON.parse(req.postData()); } catch { /* empty or non-JSON */ }
        const viewer = doc?.operationName === 'ViewerQuery' && typeof doc.query === 'string'
          && doc.variables && !Object.keys(doc.variables).length;
        posts.push({ endpoint, allowed, operation: typeof doc?.operationName === 'string'
          && /^[A-Za-z0-9_]{1,80}$/.test(doc.operationName) ? doc.operationName : null,
          ...(viewer ? { querySha: hash(doc.query), queryLength: doc.query.length,
            hasMutation: /\b(?:mutation|subscription)\b/.test(doc.query),
            extensionKeys: Object.keys(doc.extensions ?? {}).sort() } : {}) });
      }
      await (allowed ? route.continue() : route.abort('blockedbyclient'));
    });
    page.on('response', response => {
      const u = response.url();
      if (u === 'https://note.com/api/v3/graphql/auth' || u === 'https://graphql.note.com/graphql')
        responses.push({ endpoint: u.includes('graphql.note.com') ? 'graphql' : 'auth', status: response.status() });
    });
    let navigation; try { navigation = (await page.goto(url, { waitUntil: 'commit', timeout: 60000 }))?.status(); }
    catch { navigation = 'failed'; }
    await page.waitForTimeout(12000);
    const dom = await page.evaluate(() => {
      const visible = e => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
      return { body: [...document.querySelectorAll('.note-common-styles__textnote-body')].filter(visible).length,
        boundary: [...document.querySelectorAll('.note-paywall, .o-paywall .m-paywallHeader__label')].filter(visible).length,
        errorBanner: [...document.querySelectorAll('h1,h2,h3,p')].some(e => visible(e)
          && e.innerText.trim() === '申し訳ありません、ただ今障害が発生しております。') };
    });
    console.log(JSON.stringify({ sample: index + 1, navigation, dom,
      posts: posts.filter(p => p.endpoint !== 'other'),
      otherPostsBlocked: posts.filter(p => p.endpoint === 'other' && !p.allowed).length, responses }));
    await context.close();
  }
} finally { await browser.close(); }
