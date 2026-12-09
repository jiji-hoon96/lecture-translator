// 스토어 zip 을 Chrome for Testing 에 불러와 실제 확장으로 시험한다. Chrome 137 이후 일반 Chrome 은 --load-extension 을 막아서 Chrome for Testing 을 쓴다.
// 사용법: node tests/e2e.test.mjs <압축을 푼 확장 폴더> <Chrome for Testing 실행 파일>
// 가짜 강의 사이트(lecture.test, other.test), 가짜 자막 CDN(cdn.test), 가짜 번역 서버(llm.test)를 한 node 서버로 띄우고
// --host-resolver-rules 로 그 이름들을 127.0.0.1 에 묶는다.
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

const EXT = path.resolve(process.argv[2]);
const CHROME = process.argv[3];
const PORT = 8788;
const KEY = 'sk-test-e2e-123';

// ── 가짜 서버
const llmLog = [];
const vttHits = [];
const vtt = (n) => 'WEBVTT\n\n' + Array.from({ length: 6 }, (_, i) => `00:00:0${i}.000 --> 00:00:0${i}.900\nLesson ${n} sentence number ${i + 1} about caching.\n`).join('\n');
const page = (n, host) => `<!doctype html><html><head><title>Lesson ${n}</title></head><body>
<h1>Lesson ${n} (${host})</h1>
<video id="v" width="640" height="360" controls><track kind="subtitles" srclang="en" default src="http://cdn.test/c/0${n}-lesson.vtt"></video>
<div id="slide" style="font:32px sans-serif;padding:20px;background:#fff;color:#000;width:400px">Hello Region<canvas id="fig" width="200" height="110" style="display:block;margin-top:8px;background:#36c"></canvas><canvas id="avatar" width="120" height="120" style="display:block;margin-top:8px;border-radius:50%;background:#c63"></canvas></div>
<a id="next" href="/lecture/${n + 1}">next</a>
</body></html>`;
const server = http.createServer(async (req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const body = await new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
  if (host === 'llm.test') {
    let j = {};
    try { j = JSON.parse(body); } catch {}
    const user = j.messages?.at(-1)?.content;
    if (req.method !== 'POST') { res.writeHead(204, { 'access-control-allow-origin': '*' }); return res.end(); }
    const text = typeof user === 'string' ? user : JSON.stringify(user ?? '');
    llmLog.push({ path: req.url, auth: req.headers.authorization || '', model: j.model, max: j.max_tokens, kind: text.includes('[Translate JSON]') ? 'batch' : text.includes('image') || Array.isArray(user) ? 'image' : text.includes('[Transcript]') ? 'summary' : text === 'ping' ? 'ping' : 'other', at: Date.now() });
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"bad key"}'); }
    let content = 'OK';
    const m = text.match(/\[Translate JSON\]\n(\{.*\})/s);
    if (m) { const o = JSON.parse(m[1]); content = JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, `번역됨: ${v}`]))); }
    else if (Array.isArray(user)) content = text.includes('What word') ? 'HELLO' : '## 슬라이드 제목\n\n**안녕** 영역과 `code`\n\n- 첫째\n- 둘째\n\n' + (text.includes('[[figure 1]] at left') ? '[[figure 1]]\n\n| 항목 | 값 |\n|---|---|\n| 지연 | 3ms |\n\n' : '') + '<img src=x onerror="window.__xss=1">';
    else if (text.includes('[Transcript]')) content = '## 요약\n- 캐시 이야기';
    else if (text !== 'ping') content = '설명입니다';
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  }
  if (host === 'cdn.test') {
    vttHits.push(req.url);
    if (req.url.startsWith('/redir/')) { res.writeHead(302, { location: 'http://cdn.test/c/09-lesson.vtt', 'access-control-allow-origin': '*' }); return res.end(); }
    const n = Number((req.url.match(/\/0?(\d+)-/) || [])[1] || 1);
    res.writeHead(200, { 'content-type': 'text/vtt', 'access-control-allow-origin': '*' });
    return res.end(vtt(n));
  }
  const n = Number((req.url.match(/\/lecture\/(\d+)/) || [])[1] || 1);
  if (req.url.startsWith('/article')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><meta charset="utf-8"><title>A</title><nav><ul><li>Home menu</li></ul></nav><h1>Event loop basics</h1><p id="p1">The call stack runs one frame at a time.</p><p id="ko">이미 한국어인 단락입니다.</p><pre><code>setTimeout(fn, 0)</code></pre>`);
  }
  if (req.url.startsWith('/redirect-lecture')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(`<!doctype html><title>R</title><video><track kind="subtitles" srclang="en" default src="http://cdn.test/redir/05-lesson.vtt"></video>`);
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(page(n, host));
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(ok ? 'ok  ' : 'FAIL', name, detail ? `(${detail})` : ''); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await wait(250); } return null; }

const ctx = await chromium.launchPersistentContext('', {
  executablePath: CHROME,
  headless: true,
  args: [
    `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
    `--host-resolver-rules=MAP lecture.test 127.0.0.1:${PORT}, MAP other.test 127.0.0.1:${PORT}, MAP cdn.test 127.0.0.1:${PORT}, MAP llm.test 127.0.0.1:${PORT}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
  viewport: { width: 1280, height: 800 },
});
const swErrors = [];
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
sw.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') swErrors.push(`${m.type()}: ${m.text()}`); });
const extId = new URL(sw.url()).host;
check('확장이 불러와졌다', !!extId, extId);

// ── 1. 설정 저장과 키 보관
const opt = await ctx.newPage();
await opt.goto(`chrome-extension://${extId}/options.html`);
await opt.selectOption('#llmProvider', 'openai');
await opt.fill('#llmBaseUrl', 'http://llm.test/v1');
await opt.fill('#llmKey', KEY);
await opt.fill('#llmModel', 'mock-1');
await opt.click('#save');
await opt.waitForTimeout(500);
await opt.reload();
await opt.waitForTimeout(800);
check('설정을 다시 열어도 키가 남아 있다', (await opt.inputValue('#llmKey')) === KEY);
const localHasKey = await opt.evaluate(async () => { const s = await chrome.storage.local.get(null); return 'llmKey' in s || JSON.stringify(s).includes('sk-test'); });
check('chrome.storage.local 에 키가 없다(페이지 쪽 확장 코드가 못 읽음)', !localHasKey);
await opt.click('#test');
const testMsg = await until(async () => { const t = await opt.textContent('#testResult'); return /연결됐습니다|실패|못/.test(t || '') ? t : null; }, 20000);
check('연결 시험이 두 경로 모두 통과한다', /웹 페이지 안에서 보내는 번역 요청도 통과/.test(testMsg || ''), (testMsg || '').slice(0, 90));

// ── 2. 강의 페이지에서 자막 시작
const lec = await ctx.newPage();
const pageErrors = [];
lec.on('pageerror', (e) => pageErrors.push(String(e)));
await lec.goto('http://lecture.test/lecture/1');
await lec.waitForTimeout(1500);
const tabIdOf = async (url) => opt.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id, url);
const tabId = await tabIdOf('http://lecture.test/lecture/1');
await lec.bringToFront();
const startRes = await opt.evaluate(async (id) => chrome.runtime.sendMessage({ type: 'START', tabId: id }), tabId);
check('자막 시작(자막 파일 모드)', startRes?.ok && startRes.mode === 'captions', JSON.stringify(startRes));
const batches1 = await until(() => llmLog.filter((l) => l.kind === 'batch').length >= 1 && llmLog.filter((l) => l.kind === 'batch').length);
check('미리 번역 요청이 키를 달고 설정한 주소로 갔다', !!batches1 && llmLog.filter((l) => l.kind === 'batch').every((l) => l.auth === `Bearer ${KEY}` && l.path === '/v1/chat/completions' && l.model === 'mock-1'), `batch ${batches1}`);
await lec.evaluate(() => { const v = document.getElementById('v'); v.currentTime = 1; });
const overlay = await until(async () => { const t = await lec.evaluate(() => document.getElementById('lt-overlay')?.innerText || ''); return t.includes('번역됨') ? t : null; });
check('자막 박스에 번역이 보인다', !!overlay, (overlay || '').replace(/\s+/g, ' ').slice(0, 60));
const keyInDom = await lec.evaluate((k) => document.documentElement.outerHTML.includes(k), KEY);
check('페이지 DOM 어디에도 키가 없다', !keyInDom);

// ── 3. 진짜 클릭과 가짜 클릭
await lec.click('#lt-panel-btn');
await lec.waitForTimeout(500);
const before = llmLog.filter((l) => l.kind === 'summary').length;
await lec.evaluate(() => { document.querySelector('#lt-panel .lt-summarize').click(); document.querySelector('#lt-panel .lt-summarize').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
await lec.waitForTimeout(2000);
check('페이지 JS 가 누른 요약 버튼은 요청을 보내지 않는다', llmLog.filter((l) => l.kind === 'summary').length === before);
await lec.click('#lt-panel .lt-summarize');
const sum = await until(() => llmLog.filter((l) => l.kind === 'summary').length > before);
check('실제 마우스로 누른 요약 버튼은 동작한다', !!sum);
const sumText = await until(async () => { const t = await lec.evaluate(() => document.getElementById('lt-panel')?.innerText || ''); return t.includes('캐시 이야기') ? t : null; });
check('요약 노트가 패널에 그려진다', !!sumText);

// ── 4. 같은 사이트 다음 차시, 다른 사이트
const nBatchBefore = llmLog.filter((l) => l.kind === 'batch').length;
await lec.click('#lt-panel .lt-summary-back').catch(() => {});
await lec.goto('http://lecture.test/lecture/2');
const restarted = await until(() => llmLog.filter((l) => l.kind === 'batch').length > nBatchBefore, 20000);
check('같은 사이트의 다음 차시로 가면 자막이 이어진다', !!restarted);
const nBatch2 = llmLog.filter((l) => l.kind === 'batch').length;
await lec.goto('http://other.test/lecture/3');
await lec.waitForTimeout(5000);
const st = await opt.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' }));
const noticeText = await lec.evaluate(() => document.getElementById('lt-overlay')?.innerText || '');
check('다른 사이트로 가면 자막을 다시 켜지 않는다', llmLog.filter((l) => l.kind === 'batch').length === nBatch2 && !st?.active, `active=${JSON.stringify(st?.active)}`);
check('다른 사이트에서 멈췄다는 안내가 뜬다', noticeText.includes('다른 사이트로 옮겨서'), noticeText.replace(/\s+/g, ' ').slice(0, 60));

// ── 5. 리다이렉트하는 자막 파일은 따라가지 않는다
const red = await ctx.newPage();
await red.goto('http://lecture.test/redirect-lecture');
await red.waitForTimeout(1000);
const redTab = await tabIdOf('http://lecture.test/redirect-lecture');
await red.bringToFront();
vttHits.length = 0;
const redRes = await opt.evaluate(async (id) => chrome.runtime.sendMessage({ type: 'START', tabId: id }), redTab);
await red.waitForTimeout(3000);
check('리다이렉트 뒤 주소(09-lesson.vtt)로는 요청이 가지 않는다', !vttHits.some((u) => u.includes('09-lesson')), `hits=${vttHits.join(',')} start=${JSON.stringify(redRes).slice(0, 80)}`);
await opt.evaluate(() => chrome.runtime.sendMessage({ type: 'STOP' }));
await red.close();

// ── 6. 화면 일부 번역: 실제 마우스로 끌기
await lec.goto('http://lecture.test/lecture/1');
await lec.bringToFront();
await lec.waitForTimeout(1000);
const lecTab = await tabIdOf('http://lecture.test/lecture/1');
// 막을 띄우고, 막이 생기면 페이지가 가짜 pointer 이벤트로 범위를 고르려 한다
const imgBefore = llmLog.filter((l) => l.kind === 'image').length;
const regionStart = opt.evaluate(async (id) => chrome.runtime.sendMessage({ type: 'REGION_START', tabId: id }), lecTab);
const fakeResult = await Promise.race([lec.evaluate(() => new Promise((resolve) => {
  const tryIt = () => {
    const m = document.getElementById('lt-region-mask');
    if (!m) return setTimeout(tryIt, 50);
    const ev = (t, x, y) => m.dispatchEvent(new PointerEvent(t, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }));
    ev('pointerdown', 10, 10); ev('pointermove', 400, 300); ev('pointerup', 400, 300);
    setTimeout(() => resolve(!!document.getElementById('lt-region-mask')), 300);
  };
  tryIt();
})), wait(8000).then(() => 'timeout')]);
await regionStart;
check('페이지가 만든 가짜 마우스 이벤트로는 범위가 골라지지 않는다(막이 그대로 있다)', fakeResult === true, String(fakeResult));
const box = await lec.locator('#slide').boundingBox();
await lec.mouse.move(box.x + 2, box.y + 2);
await lec.mouse.down();
await lec.mouse.move(box.x + box.width - 2, box.y + box.height - 2, { steps: 8 });
await lec.mouse.up();
const img = await until(() => llmLog.filter((l) => l.kind === 'image').length > imgBefore, 20000);
check('실제 마우스로 고른 범위는 이미지 번역 요청을 보낸다', !!img);
const card = await until(async () => { const t = await lec.evaluate(() => document.getElementById('lt-region-card')?.innerText || ''); return t.includes('안녕 영역') ? t : null; });
check('화면 번역 카드에 결과가 뜬다', !!card);
const md = await lec.evaluate(() => { const b = document.querySelector('#lt-region-card .lt-region-body'); return { h2: b.querySelector('h2')?.textContent, strong: b.querySelector('strong')?.textContent, code: b.querySelector('code')?.textContent, li: b.querySelectorAll('li').length, img: [...b.querySelectorAll('img')].some((i) => !i.closest('figure') || !i.src.startsWith('data:')), xss: !!window.__xss, raw: b.textContent.includes('<img') }; });
check('화면 번역 결과의 제목, 굵게, 코드, 목록이 모양대로 그려진다', md.h2 === '슬라이드 제목' && md.strong === '안녕' && md.code === 'code' && md.li === 2, JSON.stringify(md));
check('번역 결과 속 HTML 은 요소가 되지 않고 글자로 남는다', !md.img && !md.xss && md.raw, JSON.stringify(md));
const figs = await lec.evaluate(() => { const b = document.querySelector('#lt-region-card .lt-region-body'); const kids = [...b.children].map((c) => c.tagName); return { kids, imgs: [...b.querySelectorAll('figure img')].map((i) => i.src.slice(0, 22) + ':' + i.naturalWidth), th: [...b.querySelectorAll('th')].map((t) => t.textContent), td: [...b.querySelectorAll('td')].map((t) => t.textContent) }; });
check('범위 안의 그림을 페이지 요소 위치로 잘라 표시 자리에 넣는다', figs.imgs.length === 1 && /^data:image\/(png|jpeg)/.test(figs.imgs[0]) && !figs.imgs[0].endsWith(':0') && figs.kids.indexOf('FIGURE') > figs.kids.indexOf('UL'), JSON.stringify(figs));
check('동그란 프로필 사진은 그림으로 떼지 않는다(그림은 하나만 들어간다)', figs.imgs.length === 1, JSON.stringify(figs.imgs));
const focus = await lec.evaluate(() => ({ id: document.activeElement?.id, cls: document.activeElement?.className }));
check('결과가 뜨면 포커스는 복사 버튼이 아니라 카드 자체에 간다', focus.id === 'lt-region-card', JSON.stringify(focus));
check('표는 칸까지 번역된 표로 그린다', figs.th.join() === '항목,값' && figs.td.join() === '지연,3ms', JSON.stringify(figs));
// 카드를 머리줄로 끌어 옮기고, 페이지가 만든 가짜 pointerdown 으로는 닫히지 않고, 카드 밖을 실제로 누르면 닫힌다
const head = await lec.locator('#lt-region-card .lt-region-title').boundingBox();
const cardBefore = await lec.evaluate(() => { const r = document.getElementById('lt-region-card').getBoundingClientRect(); return { x: r.left, y: r.top }; });
await lec.mouse.move(head.x + 5, head.y + head.height / 2);
await lec.mouse.down();
await lec.mouse.move(head.x - 195, head.y + head.height / 2 + 150, { steps: 8 });
await lec.mouse.up();
const cardAfter = await lec.evaluate(() => { const r = document.getElementById('lt-region-card').getBoundingClientRect(); return { x: r.left, y: r.top }; });
check('화면 번역 카드를 머리줄로 끌어 옮길 수 있다', Math.abs(cardAfter.x - cardBefore.x + 200) < 3 && Math.abs(cardAfter.y - cardBefore.y - 150) < 3, `${JSON.stringify(cardBefore)} -> ${JSON.stringify(cardAfter)}`);
await lec.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })));
check('페이지가 만든 가짜 바깥 클릭으로는 카드가 닫히지 않는다', await lec.evaluate(() => !!document.getElementById('lt-region-card')));
await lec.mouse.click(5, 790);
check('카드 밖을 실제로 누르면 카드가 닫힌다', await lec.evaluate(() => !document.getElementById('lt-region-card')));

// ── 7. 페이지 전체 번역: 팝업에서 켜고, 페이지의 가짜 클릭으로는 꺼지지 않고, 실제 클릭으로 끈다
await lec.goto('http://lecture.test/article');
await lec.waitForTimeout(800);
const artTab = await tabIdOf('http://lecture.test/article');
const batchBefore = llmLog.filter((l) => l.kind === 'batch').length;
const pageOn = await opt.evaluate(async (id) => chrome.runtime.sendMessage({ type: 'PAGE_TOGGLE', tabId: id }), artTab);
const pts = await until(async () => { const n = await lec.evaluate(() => document.querySelectorAll('lt-pt').length); return n >= 2 ? n : null; });
const where = await lec.evaluate(() => [...document.querySelectorAll('lt-pt')].map((t) => t.parentElement.id || t.parentElement.tagName));
check('페이지 번역을 켜면 제목과 단락 아래에 번역이 붙는다', pageOn?.on === true && !!pts && where.includes('p1') && where.includes('H1'), JSON.stringify(where));
check('메뉴, 한국어 단락, 코드는 번역하지 않는다', !where.includes('LI') && !where.includes('ko') && !where.includes('PRE') && !where.includes('CODE'), JSON.stringify(where));
check('페이지 번역 요청은 서비스 워커를 거쳐 키를 달고 갔다', llmLog.filter((l) => l.kind === 'batch').slice(batchBefore).every((l) => l.auth === `Bearer ${KEY}`) && llmLog.filter((l) => l.kind === 'batch').length > batchBefore);
await lec.evaluate(() => document.querySelector('#lt-page-bar .lt-page-off').click());
await lec.waitForTimeout(300);
check('페이지가 만든 가짜 클릭으로는 페이지 번역이 꺼지지 않는다', await lec.evaluate(() => !!document.getElementById('lt-page-bar') && document.querySelectorAll('lt-pt').length > 0));
await lec.locator('#lt-page-bar .lt-page-off').click();
await lec.waitForTimeout(300);
check('「원문만 보기」를 누르면 붙인 번역과 막대가 모두 사라진다', await lec.evaluate(() => !document.getElementById('lt-page-bar') && document.querySelectorAll('lt-pt').length === 0));

// ── 8. 오류 기록
const swErr = swErrors.filter((e) => !/Failed to load resource.*managed\.json|managed\.json/.test(e));
console.log('\n서비스 워커 경고·오류:', swErrors.length ? swErrors : '없음');
console.log('페이지 오류:', pageErrors.length ? pageErrors : '없음');
check('서비스 워커에 예상 밖 오류가 없다', swErr.length === 0, swErr.join(' | ').slice(0, 200));
check('페이지 스크립트 오류가 없다', pageErrors.length === 0);
console.log('번역 서버가 받은 요청:', llmLog.map((l) => l.kind).reduce((a, k) => ((a[k] = (a[k] || 0) + 1), a), {}));

await ctx.close();
server.close();
const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails} 통과, ${fails} 실패`);
process.exit(fails ? 1 : 0);
