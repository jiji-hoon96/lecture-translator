// 보안 수정 시험. 서비스 워커(background.js)를 가짜 chrome API 위에서 돌린다.
import 'fake-indexeddb/auto';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const REPO = process.argv[2];
const read = (f) => fs.readFileSync(`${REPO}/${f}`, 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('시간 초과(5초)')), 5000))]); pass++; console.log('ok  ', name); }
  catch (e) { fail++; console.log('FAIL', name, '-', e.message); }
}

// ── 가짜 chrome
function makeChrome(local) {
  const listeners = [];
  const tabs = new Map([[1, { id: 1, active: true, windowId: 9, url: 'https://lecture.example.com/c/1' }]]);
  const area = (store) => ({
    async get(keys) {
      if (keys == null) return { ...store };
      const ks = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, store[k]]));
    },
    async set(o) { Object.assign(store, o); },
    async remove(ks) { for (const k of [].concat(ks)) delete store[k]; },
  });
  return {
    listeners, tabMap: tabs,
    runtime: {
      id: 'ext', onMessage: { addListener: (f) => listeners.push(f) }, onInstalled: { addListener() {} },
      getURL: (p) => `chrome-extension://ext/${p}`, getManifest: () => ({ content_scripts: [] }),
      sendMessage: async () => ({ ok: true }), openOptionsPage() {}, getPlatformInfo() {},
    },
    storage: { local: area(local), session: area({}), onChanged: { addListener() {} } },
    tabs: {
      get: async (id) => tabs.get(id), sendMessage: async () => null,
      onRemoved: { addListener() {} }, onUpdated: { addListener() {} }, onActivated: { addListener() {} },
      captureVisibleTab: async () => 'data:image/png;base64,AAAA',
    },
    commands: { onCommand: { addListener() {} } },
    action: { onClicked: { addListener() {} } },
    offscreen: {}, scripting: {}, tabCapture: {},
  };
}

async function loadBackground(local, fetchImpl) {
  const chrome = makeChrome(local);
  const ctx = {
    chrome, console, URL, TextDecoder, Blob, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval,
    indexedDB, crypto, Response, structuredClone,
    fetch: fetchImpl,
  };
  ctx.globalThis = ctx;
  ctx.importScripts = (...files) => { for (const f of files) vm.runInContext(read(f), ctx, { filename: f }); };
  vm.createContext(ctx);
  // 용어집 fetch 는 확장 안 파일이라 따로 답한다
  const realFetch = fetchImpl;
  ctx.fetch = (url, init) => String(url).startsWith('chrome-extension://') ? Promise.resolve(new Response(String(url).endsWith('managed.json') ? 'x' : '{}', { status: String(url).endsWith('managed.json') ? 404 : 200 })) : realFetch(url, init);
  vm.runInContext(read('background.js'), ctx, { filename: 'background.js' });
  const send = (msg, sender = {}) => new Promise((resolve) => {
    let async = false;
    for (const l of chrome.listeners) { const r = l(msg, sender, resolve); if (r === true) async = true; }
    if (!async) setTimeout(() => resolve('__no_response__'), 30);
  });
  return { ctx, chrome, send };
}

const calls = [];
const okFetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return new Response('{"choices":[{"message":{"content":"x"}}]}', { status: 200 }); };

// ── 1. 키 옮기기와 페이지로 가는 설정
const local = { llmProvider: 'openai', llmBaseUrl: 'https://gw.example.com/v1', llmModel: 'm1', llmKey: 'sk-SECRET', deepgramKey: 'dg-SECRET', sttProvider: 'deepgram', topic: 'web' };
const bg = await loadBackground(local, okFetch);
await new Promise((r) => setTimeout(r, 50));

await t('예전 storage.local 의 키를 IndexedDB 로 옮기고 지운다', async () => {
  assert.equal(local.llmKey, undefined);
  assert.equal(local.deepgramKey, undefined);
  const sec = await vm.runInContext('Secrets.get()', bg.ctx);
  assert.equal(sec.llmKey, 'sk-SECRET');
  assert.equal(sec.deepgramKey, 'dg-SECRET');
});
await t('탭이 받는 설정(GET_SETTINGS)에 키가 둘 다 없다', async () => {
  const s = await bg.send({ type: 'GET_SETTINGS' }, { tab: { id: 1 } });
  assert.equal(s.llmModel, 'm1');
  assert.ok(!('llmKey' in s) && !('deepgramKey' in s));
});
await t('확장 화면이 받는 설정에는 키가 있다', async () => {
  const s = await bg.send({ type: 'GET_SETTINGS' }, {});
  assert.equal(s.llmKey, 'sk-SECRET');
});

// ── 2. 번역 요청 대리
const body = (o = {}) => JSON.stringify({ model: 'm1', max_tokens: 400, messages: [], ...o });
const tab = { id: 'ext', url: 'https://lecture.example.com/c/1', tab: { id: 1, active: true, windowId: 9 } };
await t('정확한 주소, 설정 모델이면 보내고 키를 붙인다', async () => {
  calls.length = 0;
  const r = await bg.send({ type: 'LLM_FETCH', url: 'https://gw.example.com/v1/chat/completions', init: { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer page' }, body: body() } }, tab);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-SECRET');
  assert.equal(calls[0].init.redirect, 'error');
});
for (const [name, url] of [
  ['공식 OpenAI 주소(설정과 다름)', 'https://api.openai.com/v1/chat/completions'],
  ['공식 Anthropic 주소', 'https://api.anthropic.com/v1/messages'],
  ['같은 출처 다른 경로', 'https://gw.example.com/key/generate'],
  ['같은 출처 /v1/files', 'https://gw.example.com/v1/files'],
  ['%2f 경로', 'https://gw.example.com/v1/chat/completions/..%2f..%2fadmin'],
  ['userinfo', 'https://gw.example.com@evil.com/v1/chat/completions'],
  ['쿼리 붙임', 'https://gw.example.com/v1/chat/completions?x=1'],
  ['다른 포트', 'https://gw.example.com:8443/v1/chat/completions'],
  ['http', 'http://gw.example.com/v1/chat/completions'],
]) {
  await t(`거부: ${name}`, async () => {
    calls.length = 0;
    const r = await bg.send({ type: 'LLM_FETCH', url, init: { method: 'POST', headers: {}, body: body() } }, tab);
    assert.equal(r.error, '허용되지 않은 번역 주소');
    assert.equal(calls.length, 0);
  });
}
for (const [name, b] of [
  ['다른 모델', body({ model: 'gpt-expensive' })],
  ['max_tokens 과다', body({ max_tokens: 100000 })],
  ['max_tokens 없음', JSON.stringify({ model: 'm1', messages: [] })],
  ['stream', body({ stream: true })],
  ['JSON 아님', 'hello'],
  ['본문 과다', body({ pad: 'x'.repeat(13 * 1024 * 1024) })],
]) {
  await t(`거부: ${name}`, async () => {
    calls.length = 0;
    const r = await bg.send({ type: 'LLM_FETCH', url: 'https://gw.example.com/v1/chat/completions', init: { method: 'POST', headers: {}, body: b } }, tab);
    assert.equal(r.error, '허용되지 않은 번역 요청');
    assert.equal(calls.length, 0);
  });
}
await t('탭 하나가 1분에 90번을 넘기면 거절하지 않고 기다린다', async () => {
  const sender = { tab: { id: 77, active: true } };
  const req = () => bg.send({ type: 'LLM_FETCH', url: 'https://gw.example.com/v1/chat/completions', init: { method: 'POST', headers: {}, body: body() } }, sender);
  calls.length = 0;
  const first = await Promise.all(Array.from({ length: 90 }, req));
  assert.ok(first.every((r) => r.ok), '처음 90번은 바로 간다');
  let settled = false;
  req().then(() => { settled = true; });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(settled, false, '91번째는 기다리는 중이어야 한다');
  assert.equal(calls.length, 90, '91번째는 아직 보내지 않았다');
});
await t('기다리는 요청이 200개를 넘으면 거절한다', async () => {
  const sender = { tab: { id: 78, active: true } };
  const req = () => bg.send({ type: 'LLM_FETCH', url: 'https://gw.example.com/v1/chat/completions', init: { method: 'POST', headers: {}, body: body() } }, sender);
  await Promise.all(Array.from({ length: 90 }, req));
  for (let i = 0; i < 200; i++) req();
  await new Promise((r) => setTimeout(r, 100));
  const r = await req();
  assert.match(r.error || '', /너무 많습니다/);
});

// ── 3. 시작과 중지는 확장 화면에서만
await t('탭이 보낸 START, STOP 은 무시한다', async () => {
  assert.equal(await bg.send({ type: 'START', tabId: 1 }, tab), '__no_response__');
  assert.equal(await bg.send({ type: 'STOP' }, tab), '__no_response__');
});

// ── 4. 자막 파일 받기
await t('사설 주소 모양은 받지 않는다', async () => {
  const bad = ['http://localhost./a.vtt', 'http://router./a.vtt', 'http://nas.local./a.vtt', 'http://x.home.arpa/a.vtt', 'http://x.localdomain/a.vtt',
    'http://x.intranet/a.vtt', 'http://[fec0::1]/a.vtt', 'http://[64:ff9b::7f00:1]/a.vtt', 'http://[2002:7f00:1::]/a.vtt', 'http://[::7f00:1]/a.vtt',
    'http://192.0.0.5/a.vtt', 'http://198.18.0.1/a.vtt', 'http://224.0.0.1/a.vtt', 'http://255.255.255.255/a.vtt', 'http://127.1/a.vtt', 'http://2130706433/a.vtt',
    'http://0x7f000001/a.vtt', 'http://169.254.169.254/a.vtt', 'http://[::1]/a.vtt', 'http://[::ffff:127.0.0.1]/a.vtt', 'http://10.0.0.1/a.vtt', 'http://[ff02::1]/a.vtt'];
  const passed = bad.filter((u) => vm.runInContext(`vttUrlOk(${JSON.stringify(u)})`, bg.ctx));
  assert.deepEqual(passed, []);
  assert.equal(vm.runInContext(`vttUrlOk('https://cdn.example.com/c/10-intro.vtt')`, bg.ctx), true);
});
await t('자막 파일 요청은 리다이렉트를 따라가지 않고 시간 제한이 있다', async () => {
  calls.length = 0;
  const bg2 = await loadBackground({}, async (url, init) => { calls.push({ url, init }); return new Response('WEBVTT\n\n00:00.000 --> 00:01.000\nhi', { status: 200 }); });
  const r = await bg2.send({ type: 'FETCH_VTT', url: 'https://cdn.example.com/a.vtt' }, tab);
  assert.match(r.text, /^WEBVTT/);
  assert.equal(calls.at(-1).init.redirect, 'error');
  assert.ok(calls.at(-1).init.signal);
});
await t('5MB 를 넘는 자막 파일은 끊는다', async () => {
  // 끝없는 응답 대신 8MB 응답. 예전 코드도 멈추지 않고 끝나서 결과를 비교할 수 있다
  let n = 0;
  const big = new ReadableStream({ pull(c) { if (n++ >= 8) return c.close(); c.enqueue(new TextEncoder().encode((n === 1 ? 'WEBVTT ' : '') + 'x'.repeat(1024 * 1024))); } });
  const bg3 = await loadBackground({}, async () => new Response(big, { status: 200 }));
  const r = await bg3.send({ type: 'FETCH_VTT', url: 'https://cdn.example.com/a.vtt' }, tab);
  assert.match(r.error, /너무 큽니다/);
});

// ── 5. 화면 캡처: 찍는 사이에 탭이 바뀌면 버린다
await t('찍은 뒤 탭이 비활성이면 화면을 넘기지 않는다', async () => {
  bg.chrome.tabMap.set(1, { id: 1, active: false, windowId: 9 });
  const r = await bg.send({ type: 'CAPTURE_TAB' }, tab);
  assert.ok(r.error && !r.dataUrl);
  bg.chrome.tabMap.set(1, { id: 1, active: true, windowId: 9 });
  const r2 = await bg.send({ type: 'CAPTURE_TAB' }, tab);
  assert.ok(r2.dataUrl);
});

// ── 6. 자막 문장 상한
await t('자막 문장 수와 길이에 상한이 있다', async () => {
  const ctx = {}; ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(read('lib/captions.js'), ctx);
  const C = ctx.Captions || Object.values(ctx).find((v) => v?.toSentences);
  const cues = Array.from({ length: 20000 }, (_, i) => ({ start: i, end: i + 0.5, text: `Sentence ${i}.` + (i === 0 ? ' ' + 'y'.repeat(500000) : '') }));
  const out = C.toSentences(cues);
  assert.ok(out.length <= 6000, `문장 ${out.length}`);
  assert.ok(out.every((s) => s.en.length < 5000), `가장 긴 문장 ${Math.max(...out.map((s) => s.en.length))}`);
});

// ── 7. 강의 기록 정리
await t('기록 정리는 지금 사이트의 오래된 것부터 지운다', async () => {
  const src = read('content.js');
  const fn = src.slice(src.indexOf('  function sessionsToPrune'), src.indexOf('\n  }\n', src.indexOf('  function sessionsToPrune')) + 4);
  const ctx = { URL }; vm.createContext(ctx);
  vm.runInContext(fn, ctx);
  const all = {};
  for (let i = 1; i <= 15; i++) all[`transcript:${i}`] = { url: `https://victim.example/c/${i}` };
  for (let i = 100; i <= 104; i++) all[`transcript:${i}`] = { url: `https://evil.example/x` };
  // 공격 페이지가 새 기록을 만든다: 지울 것은 evil 의 가장 오래된 것
  const out = ctx.sessionsToPrune(all, 'transcript:999', 'https://evil.example/x', 'transcript:', 20);
  assert.equal(JSON.stringify(out), JSON.stringify(['transcript:100']));
  // 같은 사이트의 기록만 있으면 가장 오래된 것
  const only = {}; for (let i = 1; i <= 20; i++) only[`transcript:${i}`] = { url: 'https://a.example/' };
  assert.equal(JSON.stringify(ctx.sessionsToPrune(only, 'transcript:999', 'https://a.example/', 'transcript:', 20)), '["transcript:1"]');
  // 지금 사이트에 지울 것이 없으면 다른 사이트의 가장 오래된 것
  assert.equal(JSON.stringify(ctx.sessionsToPrune(only, 'transcript:999', 'https://b.example/', 'transcript:', 20)), '["transcript:1"]');
});

// ── 8. 번역기 직접 요청(확장 화면)은 리다이렉트를 따라가지 않는다
await t('확장 화면의 번역 요청은 redirect error, credentials omit', async () => {
  const seen = [];
  const ctx = { fetch: async (u, i) => { seen.push(i); return new Response('{"content":[{"text":"OK"}]}', { status: 200 }); }, performance, console };
  ctx.globalThis = ctx; vm.createContext(ctx);
  vm.runInContext(read('lib/translator.js'), ctx);
  const tr = new ctx.Translator({ provider: 'anthropic', baseUrl: 'https://gw.example.com/', apiKey: 'k', model: 'm' });
  await tr.ping();
  const post = seen.find((i) => i?.method === 'POST');
  assert.equal(post.redirect, 'error');
  assert.equal(post.credentials, 'omit');
});

console.log(`\n${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
