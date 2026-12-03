// 스토어 이미지(1280x800 세 장, 440x280 한 장)를 실제 확장으로 찍는다. 가짜 강의 페이지와 가짜 번역 서버를 쓰고 ffmpeg 가 필요하다.
// 사용법: node scripts/store-images.mjs <압축을 푼 확장 폴더> <Chrome for Testing 실행 파일> dist/store-images icons/icon128.png
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const [EXT, CHROME, OUT, ICON] = process.argv.slice(2).map((p) => path.resolve(p));
const HERE = path.dirname(new URL(import.meta.url).pathname);
fs.mkdirSync(OUT, { recursive: true });
const PORT = 8790;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const LINES = [
  ["Today we're going to look at how React components keep track of state.", '오늘은 React 컴포넌트가 상태를 어떻게 기억하는지 살펴볼게요.'],
  ['The simplest tool is the useState hook.', '가장 간단한 도구는 useState 훅이에요.'],
  ['It gives you the current value and a function to update it.', '현재 값과, 그 값을 바꾸는 함수를 함께 돌려줘요.'],
  ['When you call the setter, React schedules a re-render.', 'setter 를 호출하면 React 가 다시 렌더링을 예약해요.'],
  ["That's why the new value isn't visible right away inside the same handler.", '그래서 같은 핸들러 안에서는 새 값이 바로 보이지 않아요.'],
  ['If the next state depends on the previous one, pass an updater function instead.', '다음 상태가 이전 상태에 따라 달라진다면 대신 업데이터 함수를 넘기세요.'],
  ['Once the logic grows, useReducer keeps every transition in one place.', '로직이 커지면 useReducer 가 모든 상태 전환을 한곳에 모아 줘요.'],
  ['The reducer is a pure function that takes the state and an action.', '리듀서는 상태와 액션을 받는 순수 함수예요.'],
  ['It returns the next state without mutating the old one.', '이전 상태를 바꾸지 않고 다음 상태를 돌려주죠.'],
  ['This makes the update logic easy to test on its own.', '그래서 업데이트 로직을 따로 떼어 테스트하기 쉬워요.'],
  ['For state that many components share, you can lift it up or use context.', '여러 컴포넌트가 함께 쓰는 상태라면 위로 끌어올리거나 context 를 쓸 수 있어요.'],
  ['But context re-renders every consumer when the value changes.', '다만 context 는 값이 바뀌면 그 값을 쓰는 모든 컴포넌트를 다시 렌더링해요.'],
  ['So keep frequently changing values out of a single big context.', '그러니 자주 바뀌는 값은 큰 context 하나에 몰아넣지 마세요.'],
  ["Let's open the counter example and refactor it step by step.", '이제 카운터 예제를 열어서 한 단계씩 리팩터링해 볼게요.'],
];
const KO = new Map(LINES);
const ts = (s) => `00:00:${String(Math.floor(s)).padStart(2, '0')}.000`;
const VTT = 'WEBVTT\n\n' + LINES.map(([en], i) => `${ts(i * 4)} --> ${ts(i * 4 + 3.9)}\n${en}\n`).join('\n');
const SUMMARY = ['## 핵심', '- useState 는 현재 값과 setter 를 돌려주고, setter 는 다시 렌더링을 예약한다', '- 다음 상태가 이전 상태에 달려 있으면 업데이터 함수를 넘긴다', '- 상태 전환이 많아지면 useReducer 로 한곳에 모은다', '## 기억할 것', '- 리듀서는 이전 상태를 바꾸지 않는 순수 함수라 따로 테스트하기 쉽다', '- context 는 값이 바뀌면 모든 소비자를 다시 렌더링한다'].join('\n');

// ── 강의 영상: 슬라이드 한 장을 90초 영상으로 만든다
const SLIDE = `<!doctype html><html><body style="margin:0;width:1280px;height:720px;background:#0f1720;color:#e8edf2;font-family:-apple-system,Helvetica,sans-serif">
<div style="padding:70px 90px">
<div style="font-size:24px;color:#7dd3fc;letter-spacing:.04em">LESSON 3</div>
<div style="font-size:60px;font-weight:700;margin-top:12px">Keeping State in React</div>
<div style="font-size:30px;color:#a9b4c0;margin-top:18px">useState, updater functions, and when to reach for useReducer</div>
<pre style="margin-top:54px;font:28px/1.6 Menlo,monospace;background:#16212c;padding:30px 36px;border-radius:14px;color:#dbe4ec">const [count, setCount] = useState(0);

// increase by one on every click
setCount(prev =&gt; prev + 1);</pre>
</div></body></html>`;

const server = http.createServer(async (req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const body = await new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
  if (host === 'llm.test') {
    if (req.method !== 'POST') { res.writeHead(204); return res.end(); }
    const j = JSON.parse(body || '{}');
    const user = j.messages?.at(-1)?.content;
    const text = typeof user === 'string' ? user : JSON.stringify(user ?? '');
    let content = 'OK';
    const m = text.match(/\[Translate JSON\]\n(\{.*\})/s);
    if (m) content = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(m[1])).map(([k, v]) => [k, KO.get(v) || v])));
    else if (text.includes('What word')) content = 'OK';
    else if (Array.isArray(user)) content = 'React 에서 상태 다루기\n\nconst [count, setCount] = useState(0);\n\n// 클릭할 때마다 1씩 늘린다\nsetCount(prev => prev + 1);';
    else if (text.includes('[Transcript]')) content = SUMMARY;
    else if (text.includes('[Sentence to explain]')) content = 'setter 는 값을 그 자리에서 바꾸지 않고, 다음 렌더링 때 이 값으로 그려 달라고 예약만 해요. 그래서 같은 함수 안에서 바로 읽으면 아직 예전 값이 나옵니다.';
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  }
  if (host === 'cdn.test') {
    if (req.url.endsWith('.vtt')) { res.writeHead(200, { 'content-type': 'text/vtt', 'access-control-allow-origin': '*' }); return res.end(VTT); }
    if (req.url.endsWith('.mp4')) {
      const f = fs.readFileSync(path.join(OUT, '..', 'slide.mp4'));
      res.writeHead(200, { 'content-type': 'video/mp4', 'access-control-allow-origin': '*', 'accept-ranges': 'bytes', 'content-length': f.length });
      return res.end(f);
    }
  }
  const lessons = ['Why state matters', 'Props vs state', 'Keeping State in React', 'Reducers in practice', 'Sharing state with context', 'Server state basics'];
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Keeping State in React</title>
<style>body{margin:0;background:#f4f5f7;font-family:-apple-system,Helvetica,sans-serif;color:#1d2330}
header{height:56px;display:flex;align-items:center;padding:0 28px;background:#fff;border-bottom:1px solid #e3e6ea;font-weight:600}
header span{color:#6b7480;font-weight:400;margin-left:12px}
main{display:flex;gap:24px;padding:24px 28px}
video{width:900px;height:506px;background:#000;border-radius:10px;display:block}
aside{flex:1;background:#fff;border:1px solid #e3e6ea;border-radius:10px;padding:16px}
aside h3{margin:0 0 10px;font-size:14px;color:#6b7480}
aside div{padding:10px 8px;border-radius:6px;font-size:14px}
aside div.on{background:#eef4ff;color:#1f4fd1;font-weight:600}
h1{font-size:20px;margin:16px 0 4px}p{margin:0;color:#6b7480;font-size:14px}</style></head><body>
<header>Frontend Course<span>React State Basics</span></header>
<main><section><video id="v" controls preload="auto" src="http://cdn.test/v/lesson-3.mp4"><track kind="subtitles" srclang="en" default src="http://cdn.test/c/03-keeping-state.vtt"></video>
<h1>3. Keeping State in React</h1><p>14 min · Lesson 3 of 6</p></section>
<aside><h3>Lessons</h3>${lessons.map((l, i) => `<div class="${i === 2 ? 'on' : ''}">${i + 1}. ${l}</div>`).join('')}</aside></main></body></html>`);
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const ctx = await chromium.launchPersistentContext('', {
  executablePath: CHROME, headless: true, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--host-resolver-rules=MAP lecture.test 127.0.0.1:${PORT}, MAP cdn.test 127.0.0.1:${PORT}, MAP llm.test 127.0.0.1:${PORT}`, '--autoplay-policy=no-user-gesture-required', '--hide-scrollbars'],
});

// 슬라이드 영상 만들기
const sp = await ctx.newPage();
await sp.setViewportSize({ width: 1280, height: 720 });
await sp.setContent(SLIDE);
const slidePng = path.join(OUT, '..', 'slide.png');
await sp.screenshot({ path: slidePng });
await sp.close();
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', slidePng, '-t', '60', '-r', '10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(OUT, '..', 'slide.mp4')]);

const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const opt = await ctx.newPage();
await opt.goto(`chrome-extension://${extId}/options.html`);
await opt.selectOption('#llmProvider', 'openai');
await opt.fill('#llmBaseUrl', 'http://llm.test/v1');
await opt.fill('#llmKey', 'sk-demo');
await opt.fill('#llmModel', 'demo-model');
await opt.fill('#topic', 'React 상태 관리');
await opt.click('#save');
await wait(500);
// 원문과 번역을 함께 보이고, 자막 박스를 영상 아래쪽 안에 둔다
await opt.evaluate(() => chrome.storage.local.set({ showEnglish: true, overlayPos: { left: 118, top: 318 } }));

const lec = await ctx.newPage();
await lec.goto('http://lecture.test/course/react-state/3-keeping-state');
await lec.waitForFunction(() => document.getElementById('v').readyState >= 2, null, { timeout: 15000 }).catch(() => console.log('영상 준비 안 됨'));
await lec.bringToFront();
const tabId = await opt.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.url?.includes('lecture.test'))?.id);
await lec.bringToFront();
console.log('start', await opt.evaluate((id) => chrome.runtime.sendMessage({ type: 'START', tabId: id }), tabId));
await lec.bringToFront();
await lec.waitForFunction(() => (document.getElementById('lt-overlay')?.innerText || '').includes('예약'), null, { timeout: 20000 }).catch(() => {});
// 앞 문장부터 재생해 자막 줄이 쌓이게 한다
await lec.evaluate(() => { const v = document.getElementById('v'); v.muted = true; v.currentTime = 4.2; v.playbackRate = 2; v.play(); });
await lec.waitForFunction(() => document.getElementById('v').currentTime > 13.3, null, { timeout: 20000 });
await lec.evaluate(() => document.getElementById('v').pause());
await wait(1500);
// 자막 박스를 영상 아래쪽 가운데로
await lec.mouse.move(640, 300);
await wait(300);
await lec.mouse.move(1200, 780);
await wait(600);
await lec.screenshot({ path: path.join(OUT, '1-captions.png') });

// 2. 기록 패널과 요약 노트
await lec.click('#lt-panel-btn');
await wait(800);
await lec.click('#lt-panel .lt-summarize');
await lec.waitForFunction(() => (document.getElementById('lt-panel')?.innerText || '').includes('기억할 것'), null, { timeout: 15000 }).catch(() => {});
await lec.mouse.move(300, 700);
await wait(600);
await lec.screenshot({ path: path.join(OUT, '2-summary.png') });
await lec.click('#lt-panel .lt-summary-back').catch(() => {});
await wait(400);
await lec.click('.lt-panel-close').catch(() => {});
await wait(400);

// 3. 화면 일부 번역: 영상 속 슬라이드의 코드 부분을 고른다
await opt.evaluate((id) => chrome.runtime.sendMessage({ type: 'REGION_START', tabId: id }), tabId);
await lec.bringToFront();
await lec.waitForSelector('#lt-region-mask', { timeout: 8000 });
const vb = await lec.locator('#v').boundingBox();
const sx = vb.width / 1280, sy = vb.height / 720;
await lec.mouse.move(vb.x + 80 * sx, vb.y + 60 * sy);
await lec.mouse.down();
await lec.mouse.move(vb.x + 900 * sx, vb.y + 520 * sy, { steps: 10 });
await lec.mouse.up();
await lec.waitForFunction(() => (document.getElementById('lt-region-card')?.innerText || '').includes('1씩'), null, { timeout: 20000 }).catch(() => {});
await lec.mouse.move(1200, 780);
await wait(800);
await lec.screenshot({ path: path.join(OUT, '3-region.png') });

// 4. 홍보 이미지 440x280
const promo = await ctx.newPage();
await promo.setViewportSize({ width: 440, height: 280 });
const icon = fs.readFileSync(ICON).toString('base64');
await promo.setContent(`<!doctype html><html><body style="margin:0;width:440px;height:280px;background:#111418;color:#f2f4f7;font-family:-apple-system,Helvetica,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:0 36px;box-sizing:border-box">
<img src="data:image/png;base64,${icon}" width="64" height="64" style="border-radius:14px">
<div style="font-size:30px;font-weight:700;margin-top:18px;letter-spacing:-.01em">Lecture Translator</div>
<div style="font-size:17px;color:#c3cad3;margin-top:8px;line-height:1.45">영어 개발 강의에<br>한국어 자막을 함께 띄웁니다</div>
<div style="position:absolute;right:36px;bottom:30px;font-size:13px;color:#ffd84d;font-weight:600">EN → KO</div>
</body></html>`);
await promo.screenshot({ path: path.join(OUT, 'promo-440x280.png') });

await ctx.close();
server.close();
console.log('done');
