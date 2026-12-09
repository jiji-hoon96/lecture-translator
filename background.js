// 서비스 워커: 시작/중지 제어, tabCapture → offscreen 문서, 자막 메시지 중계.
importScripts('lib/managed.js', 'lib/secrets.js');
// 예전 버전이 storage.local 에 둔 키를 IndexedDB 로 옮긴다. 설정을 읽기 전에 끝나 있어야 한다
const migrated = Secrets.migrate().catch((e) => console.warn('키를 옮기지 못함:', e));
const OFFSCREEN = 'offscreen.html';
let active = null; // { tabId, mode: 'offscreen' | 'fallback' | 'captions' }
// 서비스 워커는 30초쯤 쉬면 내려가서 전역 변수가 사라진다. 실행 상태는 storage.session 에도 둔다
const restored = chrome.storage.session.get('active').then((s) => { active = s.active || null; });
function setActive(v) { active = v; chrome.storage.session.set({ active: v }); }

// 처음 설치하면 설정 화면부터 연다. 번역 모델과 키가 없으면 아무것도 되지 않는다
chrome.runtime.onInstalled.addListener(({ reason }) => { if (reason === 'install') chrome.runtime.openOptionsPage(); });

let glossaryCache = null;
// 용어집은 늘 확장에 든 glossary.json 을 쓴다. 예전 버전이 저장소에 남긴 용어집이 새 용어집을 가리지 않게
async function loadGlossary() {
  glossaryCache ??= fetch(chrome.runtime.getURL('glossary.json')).then((r) => r.json()).catch(() => ({}));
  return glossaryCache;
}
// forTab: 웹 페이지(콘텐츠 스크립트)로 보내는 설정이면 키를 모두 뺀다. 번역 요청은 LLM_FETCH 에서 서비스 워커가 키를 붙인다
async function loadSettings({ forTab = false } = {}) {
  await migrated;
  const s = await chrome.storage.local.get(null);
  for (const k of Secrets.KEYS) delete s[k];
  if (!forTab) Object.assign(s, await Secrets.get());
  // 강의 기록과 사용량은 설정이 아니므로 START 메시지에 실려 가지 않게 뺀다
  for (const k of Object.keys(s)) if (k.startsWith('transcript:') || k.startsWith('pretrans:') || k === 'usage' || k === 'glossary') delete s[k];
  s.sourceLang ||= 'en';
  s.targetLang ||= 'ko';
  // 예전 「영어 원문」 체크박스를 끈 사람만 우리말 쪽으로 옮긴다
  s.termStyle ||= s.termsEnglish === false ? 'korean' : 'balanced';
  s.glossary = await loadGlossary();
  // 팀 배포본이면 번역 API 설정은 zip 에 든 값이 이긴다
  const managed = await Managed.load();
  if (managed) Object.assign(s, managed);
  if (forTab) for (const k of Secrets.KEYS) delete s[k];
  return s;
}

async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument?.();
  if (has) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN,
    reasons: ['USER_MEDIA'],
    justification: '탭 오디오를 캡처해 실시간 자막을 생성합니다.',
  });
}

// 확장을 설치하거나 다시 불러오기 전부터 열려 있던 탭에는 콘텐츠 스크립트가 없다. 응답이 없으면 지금 넣는다
async function ensureContent(tabId) {
  const alive = await chrome.tabs.sendMessage(tabId, { type: 'PING' }).catch(() => null);
  if (alive?.ok) return true;
  const scripts = chrome.runtime.getManifest().content_scripts;
  const cs = scripts.find((c) => c.css) || scripts[0];
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: cs.css });
    // 키 가드를 먼저 넣는다. 이미 열린 탭이라 페이지 리스너보다 늦지만, 가드 없이 도는 것보다 낫다
    for (const c of scripts) if (c !== cs) await chrome.scripting.executeScript({ target: { tabId }, files: c.js }).catch(() => {});
    await chrome.scripting.executeScript({ target: { tabId }, files: cs.js });
    return true;
  } catch (e) {
    console.warn('콘텐츠 스크립트를 넣지 못함:', e);
    return false;
  }
}

// YouTube 는 CC 가 켜져야 자막 파일을 받는다. 페이지 쪽(MAIN world)에서 플레이어 API 로 강의 언어 자막을 켠다.
// 강의 언어 트랙 중 사람이 만든 자막을 먼저, 없으면 자동 생성 자막을 고른다. 화면의 YouTube 자막은 콘텐츠 스크립트가 숨긴다.
// wasOn: 켜기 전에 이미 CC 가 켜져 있었는지. 꺼져 있었으면 중지할 때 다시 끈다
function enableYouTubeCaptions(lang) {
  const p = document.getElementById('movie_player');
  if (!p?.getPlayerResponse) return { result: 'no-player' };
  const tracks = p.getPlayerResponse()?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  // auto 면 자동 생성(asr) 트랙을 고른다. YouTube 가 영상에서 실제로 말하는 언어로 만든 트랙이라서다
  const same = lang === 'auto' ? [] : tracks.filter((t) => t.languageCode.split('-')[0] === lang);
  const pick = lang === 'auto' ? (tracks.find((t) => t.kind === 'asr') || tracks[0]) : (same.find((t) => t.kind !== 'asr') || same[0] || tracks[0]);
  if (!pick) return { result: 'no-tracks' };
  let wasOn = false;
  try { wasOn = !!p.getOption?.('captions', 'track')?.languageCode; } catch {}
  try { p.loadModule?.('captions'); } catch {}
  p.setOption('captions', 'track', { languageCode: pick.languageCode, ...(pick.kind ? { kind: pick.kind } : {}) });
  return { result: pick.languageCode + (pick.kind === 'asr' ? ' (auto)' : ''), wasOn };
}
function disableYouTubeCaptions() {
  const p = document.getElementById('movie_player');
  try { p?.unloadModule?.('captions'); } catch {}
}

// 시작과 중지는 한 줄로 세워 차례대로 처리한다. 시작이 끝나기 전에 누른 중지가 무시되고 자막이 켜지던 문제,
// 시작이 겹쳐 파이프라인이 둘 돌던 문제를 막는다. startGen 은 중지가 들어오면 바뀌어, 돌고 있는 시작이 일찍 멈추게 한다
let chain = Promise.resolve();
const serial = (fn) => (chain = chain.then(fn, fn));
let startGen = 0;

// 돌려주는 skip 은 자막을 찾았지만 쓰지 않은 이유다. 지금은 { reason: 'lang', text }(YouTube 자막이 강의 언어와 다름)뿐이고, text 는 사용자에게 보일 안내다
async function tryCaptions(tabId, settings, attempts, gen) {
  let skip = null;
  for (let i = 0; i < attempts && gen === startGen; i++) {
    const cap = await chrome.tabs.sendMessage(tabId, { type: 'CAPTIONS_TRY', settings }).catch(() => null);
    if (cap?.ok) return { ok: true };
    skip = cap?.skip || skip;
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 700));
  }
  return { ok: false, skip };
}


// 로컬 음성 인식 서버가 떠 있는지 미리 본다. 꺼져 있으면 자막 박스에 「듣는 중」과 오류가 같이 뜨던 대신, 팝업에서 바로 알려 준다.
// WebSocket 으로 열어 보면 서버가 꺼져 있을 때 Chrome 이 실패를 확장 오류 목록에 남겨서, 같은 포트에 HTTP 로 묻는다.
// 서버는 /health 에 200 으로 답한다. /health 가 없는 예전 서버도 WebSocket 이 아닌 요청에 HTTP 오류(426 등)로 답하므로 응답만 오면 떠 있는 것이다
async function probeStt(wsUrl, ms = 1500) {
  let url;
  try {
    const u = new URL(wsUrl);
    if (!/^wss?:$/.test(u.protocol)) return false;
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/health';
    u.search = '';
    url = u.href;
  } catch { return false; }
  try {
    await fetch(url, { cache: 'no-store', credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(ms) });
    return true;
  } catch { return false; }
}
const STT_DOWN = [
  '이 영상에서 번역할 자막을 찾지 못해 소리를 직접 받아써야 하는데, 받아쓰기 프로그램(로컬 음성 인식 서버)이 꺼져 있습니다.',
  '플레이어에 자막(CC) 버튼이 있으면 켜고 영상을 재생한 뒤 다시 시작해 보세요.',
  '자막이 없는 영상이면 로컬 음성 인식 서버를 켠 뒤 다시 시작하세요. 설치와 실행 방법은 GitHub 의 lecture-translator README 에 있습니다.',
].join('\n');

async function start(tabId) {
  const gen = startGen;
  await restored;
  // 다른 탭에서 돌고 있으면 먼저 끈다(탭 오디오 캡처와 offscreen 문서는 하나뿐이다)
  if (active && active.tabId !== tabId) await stop();
  else if (active) return { ok: true, mode: active.mode };
  const settings = await loadSettings();
  const tabSettings = await loadSettings({ forTab: true });
  if (!settings.llmModel) {
    chrome.runtime.openOptionsPage();
    return { ok: false, error: '번역 모델이 정해지지 않았습니다. 설정 화면에서 번역 모델을 먼저 입력하세요.' };
  }
  // 주소를 비우면 공식 API 로 가는데, 공식 API 는 키가 있어야 한다(로컬 서버만 키 없이 된다)
  if (!settings.llmKey && !settings.llmBaseUrl) {
    chrome.runtime.openOptionsPage();
    return { ok: false, error: '번역 API 키가 없습니다. 설정 화면에서 API 키를 넣거나, 키가 필요 없는 로컬 서버라면 Base URL 을 입력하세요.' };
  }
  if (!(await ensureContent(tabId))) return { ok: false, error: '이 페이지에는 자막을 띄울 수 없습니다. 브라우저 설정 화면이나 웹 스토어 같은 페이지는 확장이 손댈 수 없습니다.' };
  // 페이지가 자막 파일(VTT)을 받아 두었으면 음성 인식 없이 그 자막을 미리 번역해 쓴다.
  // YouTube 는 강의 언어 자막을 직접 켜고, 플레이어가 자막을 받아 올 때까지 잠깐 기다린다
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  let attempts = 1, ytCcOff = false;
  if (/^https:\/\/(www\.|m\.)?youtube\.com\/watch/.test(tab?.url || '')) {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: enableYouTubeCaptions, args: [settings.sourceLang] }).catch(() => [{}]);
    const res = r?.result || {};
    if (res.result && !String(res.result).startsWith('no-')) { attempts = 6; ytCcOff = !res.wasOn; }
  }
  const tried = await tryCaptions(tabId, tabSettings, attempts, gen);
  if (tried.ok) { setActive({ tabId, mode: 'captions', ytCcOff, origin: originOf(tab?.url) }); return { ok: true, mode: 'captions' }; }
  const langSkip = tried.skip?.reason === 'lang' ? tried.skip.text : '';
  if (ytCcOff) chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: disableYouTubeCaptions }).catch(() => {});
  if (gen !== startGen) return { ok: false, error: '시작을 취소했습니다.' };
  if (settings.sttProvider === 'deepgram' ? !settings.deepgramKey : !(await probeStt(settings.localSttUrl || 'ws://localhost:8765'))) {
    // 자막을 언어 때문에 건너뛰었으면 그 안내가 먼저다. CC 를 켜라는 일반 안내는 이 경우 맞지 않는다
    if (langSkip) return { ok: false, error: `${langSkip}\n자막 없이 소리를 받아쓰려면 로컬 음성 인식 서버를 켠 뒤 다시 시작하세요(방법은 GitHub 의 lecture-translator README).` };
    return { ok: false, error: settings.sttProvider === 'deepgram' ? '음성 인식(Deepgram) API 키가 없습니다. 설정에서 키를 넣은 뒤 다시 시작하세요.' : STT_DOWN };
  }
  // 한 번의 실행을 가리키는 값. 자막 메시지에 실려 와서, 중지한 뒤 늦게 온 번역이 새 기록에 섞이지 않게 한다
  const run = crypto.randomUUID();
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await ensureOffscreen();
    const r = await chrome.runtime.sendMessage({ type: 'OFFSCREEN_START', streamId, tabId, settings: { ...settings, run } });
    if (!r?.ok) throw new Error(r?.error || 'offscreen 응답 없음');
    setActive({ tabId, mode: 'offscreen', run });
  } catch (e) {
    // Arc/Dia 등에서 tabCapture가 막힌 경우 → 콘텐츠 스크립트가 getDisplayMedia로 직접 캡처
    console.warn('tabCapture 실패, 폴백 사용:', e);
    // 이 시작이 만든 문서만 닫는다. 시작은 한 줄로 처리하므로 다른 시작의 문서를 닫을 일은 없다
    await chrome.offscreen.closeDocument().catch(() => {});
    try {
      // 페이지 안 폴백에서 Deepgram 을 쓰면 그 탭이 Deepgram 에 직접 연결하므로, 사용자가 시작한 이 탭에만 Deepgram 키를 보낸다
      const dg = settings.sttProvider === 'deepgram' ? { deepgramKey: settings.deepgramKey } : {};
      await chrome.tabs.sendMessage(tabId, { type: 'FALLBACK_START', settings: { ...tabSettings, ...dg, run } });
    } catch {
      return { ok: false, error: '이 탭과 연결되지 않았습니다. 탭을 새로 고친 뒤 다시 시작하세요.' };
    }
    setActive({ tabId, mode: 'fallback', run });
  }
  chrome.tabs.sendMessage(tabId, { type: 'STATUS', status: 'connecting', run, topic: settings.topic, sourceLang: settings.sourceLang, targetLang: settings.targetLang }).catch(() => {});
  return { ok: true, mode: active.mode };
}

async function stop() {
  await restored;
  if (!active) return { ok: true };
  const { tabId, mode, ytCcOff } = active;
  setActive(null);
  if (mode === 'offscreen') {
    // 마지막 문장의 번역이 끝날 때까지 기다린 뒤 문서를 닫는다(offscreen.js 가 최대 몇 초만 기다린다)
    await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' }).catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
  } else if (mode === 'captions') {
    await chrome.tabs.sendMessage(tabId, { type: 'CAPTIONS_STOP' }).catch(() => {});
    if (ytCcOff) chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: disableYouTubeCaptions }).catch(() => {});
  } else {
    await chrome.tabs.sendMessage(tabId, { type: 'FALLBACK_STOP' }).catch(() => {});
  }
  chrome.tabs.sendMessage(tabId, { type: 'STATUS', status: 'stopped' }).catch(() => {});
  return { ok: true };
}

// ── 자막 파일 대신 받기. 아무 주소나 대신 받아 주는 통로가 되지 않게 막는다.
// 웹 페이지가 내부망 주소를 .vtt 로 꾸며 자막 후보에 올릴 수 있어서, 사설망과 이 컴퓨터 주소를 막고 VTT 본문만 돌려준다
// 주소 모양만 본다. 공개 도메인이 사설 IP 로 풀리는 경우(DNS)는 확장에서 막을 수 없다
function isPrivateHost(host) {
  // 끝의 점(localhost.)은 같은 주소라 떼고 본다
  const h = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (h === 'localhost' || /\.(localhost|local|localdomain|internal|intranet|lan|home|home\.arpa|corp)$/.test(h) || !h.includes('.') && !h.includes(':')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
  }
  // IPv6: 루프백, IPv4 를 품은 주소(::, ::ffff:, 64:ff9b::, 2002:), 사설(fc, fd), 링크·사이트 로컬(fe80~feff), 멀티캐스트(ff)
  return h.includes(':') && (h.startsWith('::') || /^f[cdf]/.test(h) || /^fe[89a-f]/.test(h) || h.startsWith('64:ff9b:') || h.startsWith('2002:'));
}
function originOf(url) { try { return new URL(url).origin; } catch { return ''; } }
// 응답 본문을 상한까지만 읽는다. 끝없이 흘리는 응답이 서비스 워커 메모리를 채우지 않게 한다
const MAX_CAPTION_BYTES = 5 * 1024 * 1024;
async function readCapped(r, max = MAX_CAPTION_BYTES) {
  const reader = r.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { reader.cancel().catch(() => {}); throw new Error('자막 파일이 너무 큽니다'); }
    chunks.push(value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
}
function vttUrlOk(raw) {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) && /\.vtt$/i.test(u.pathname) && !u.username && !u.password && !isPrivateHost(u.hostname);
  } catch { return false; }
}

// ── 번역 요청 대리. 지금 설정의 번역 주소 하나와 정확히 같을 때만 보내고, 키는 여기서 붙인다.
// lib/translator.js 의 _request 가 만드는 주소와 같은 규칙이다
function llmEndpoint(s) {
  if (s.llmProvider === 'anthropic') return (s.llmBaseUrl || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/messages';
  return (s.llmBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions';
}
function llmUrlOk(raw, s) {
  try {
    const u = new URL(raw), e = new URL(llmEndpoint(s));
    return !u.username && !u.password && /^https?:$/.test(u.protocol) && !u.search && !u.hash && u.href === e.href;
  } catch { return false; }
}
// 본문도 본다. 설정한 모델이어야 하고, 출력 길이와 본문 크기에 상한을 둔다(번역기가 쓰는 최대값은 8000 토큰)
const MAX_LLM_BODY = 12 * 1024 * 1024;
function llmBodyOk(body, s) {
  if (typeof body !== 'string' || body.length > MAX_LLM_BODY) return false;
  let b;
  try { b = JSON.parse(body); } catch { return false; }
  return b && b.model === s.llmModel && Number.isFinite(b.max_tokens) && b.max_tokens > 0 && b.max_tokens <= 8000 && !b.stream;
}
// 보내는 곳(탭 또는 확장 화면)마다 1분에 보낼 수 있는 번역 요청 수. 넘으면 거절하지 않고 자리가 날 때까지 기다린다.
// 거절하면 미리 번역이 묶음을 반으로 나눠 다시 보내다가 실패로 끝나서다. 2분 넘게 기다려야 하거나 기다리는 요청이 너무 많으면 거절한다
const LLM_RATE = 90;
const LLM_MAX_WAIT = 120000;
const LLM_MAX_PENDING = 200;
const llmCalls = new Map();
const llmPending = new Map();
async function llmSlot(key) {
  if ((llmPending.get(key) || 0) >= LLM_MAX_PENDING) return false;
  llmPending.set(key, (llmPending.get(key) || 0) + 1);
  try {
    const deadline = Date.now() + LLM_MAX_WAIT;
    for (;;) {
      const now = Date.now();
      const recent = (llmCalls.get(key) || []).filter((t) => now - t < 60000);
      llmCalls.set(key, recent);
      if (recent.length < LLM_RATE) { recent.push(now); return true; }
      const wait = 60000 - (now - recent[0]) + 50;
      if (now + wait > deadline) return false;
      await new Promise((r) => setTimeout(r, wait));
    }
  } finally {
    llmPending.set(key, llmPending.get(key) - 1);
  }
}
const PASS_HEADERS = ['content-type', 'anthropic-version', 'anthropic-dangerous-direct-browser-access'];
// 서비스 워커는 응답을 30초 넘게 기다리면 내려갈 수 있다. 요약 노트처럼 긴 요청 동안은 확장 API 를 불러 살려 둔다
async function keepAlive(promise) {
  const t = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
  try { return await promise; } finally { clearInterval(t); }
}

// 확장 자기 페이지(팝업, 설정, offscreen)에서 온 메시지인가. 탭으로 연 설정 화면도 sender.tab 이 있어서 탭 유무로는 가를 수 없다.
// 콘텐츠 스크립트의 sender.url 은 그 웹 페이지 주소라 여기 걸리지 않는다
function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'START' && fromExtensionPage(sender)) { serial(() => start(msg.tabId)).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'STOP' && fromExtensionPage(sender)) { startGen++; serial(stop).then(sendResponse, () => sendResponse({ ok: true })); return true; }
  // 콘텐츠 스크립트가 더 나은 자막 출처를 찾았을 때(음성 인식 중 YouTube CC 켜기) 같은 탭에서 다시 시작
  if (msg.type === 'RESTART' && sender.tab) {
    serial(async () => { await restored; if (active?.tabId !== sender.tab.id) return; await stop(); await start(sender.tab.id); });
  }
  // 자막 파일은 다른 도메인(자막 전용 CDN 등)에 있어 콘텐츠 스크립트가 직접 받으면 CORS 에 막힐 수 있다.
  // 서비스 워커는 host_permissions 로 받을 수 있다
  if (msg.type === 'FETCH_VTT') {
    if (!vttUrlOk(msg.url)) { sendResponse({ error: 'vtt 주소가 아님' }); return; }
    // 리다이렉트는 따라가지 않는다. 따라가면 검사를 통과한 주소가 내부망 주소로 넘겨도 요청이 이미 나간 뒤다
    fetch(msg.url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20000) })
      .then(async (r) => {
        if (!r.ok) return sendResponse({ error: `HTTP ${r.status}`, status: r.status });
        const text = await readCapped(r);
        if (!/^﻿?WEBVTT/.test(text)) return sendResponse({ error: 'VTT 파일이 아님' });
        sendResponse({ text });
      })
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }
  // YouTube 자막. 플레이어가 받은 주소를 그대로 쓰되(일회용 토큰 포함) 형식만 json3 으로 맞춘다
  if (msg.type === 'FETCH_TIMEDTEXT') {
    let url = null;
    try {
      const u = new URL(msg.url);
      // tlang 은 YouTube 자동 번역이다. 원문 자막을 받아야 하므로 지운다
      if (u.protocol === 'https:' && /(^|\.)youtube\.com$/.test(u.hostname) && u.pathname === '/api/timedtext') { u.searchParams.set('fmt', 'json3'); u.searchParams.delete('tlang'); url = u.href; }
    } catch {}
    if (!url) { sendResponse({ error: 'YouTube 자막 주소가 아님' }); return; }
    fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) }).then(async (r) => (r.ok ? sendResponse({ text: await readCapped(r) }) : sendResponse({ error: `HTTP ${r.status}` })))
      .catch((e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }
  // 페이지 안의 번역기 대신 번역 요청을 보낸다. 페이지 쪽에는 키가 없고 여기서 붙인다
  if (msg.type === 'LLM_FETCH') {
    loadSettings().then(async (s) => {
      if (msg.init?.method !== 'POST' || typeof msg.url !== 'string' || !llmUrlOk(msg.url, s)) return sendResponse({ error: '허용되지 않은 번역 주소' });
      if (!llmBodyOk(msg.init.body, s)) return sendResponse({ error: '허용되지 않은 번역 요청' });
      if (!(await keepAlive(llmSlot(sender.tab ? `tab:${sender.tab.id}` : 'ext')))) return sendResponse({ error: '번역 요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.' });
      const headers = {};
      for (const [k, v] of Object.entries(msg.init.headers || {})) if (PASS_HEADERS.includes(k.toLowerCase())) headers[k.toLowerCase()] = v;
      if (s.llmKey) {
        if (s.llmProvider === 'anthropic') headers['x-api-key'] = s.llmKey;
        else headers.authorization = `Bearer ${s.llmKey}`;
      }
      try {
        const r = await keepAlive(fetch(msg.url, { method: 'POST', headers, body: msg.init.body, redirect: 'error', credentials: 'omit' }));
        sendResponse({ ok: r.ok, status: r.status, text: await r.text() });
      } catch (e) { sendResponse({ error: String(e.message || e) }); }
    }, (e) => sendResponse({ error: String(e.message || e) }));
    return true;
  }
  if (msg.type === 'REGION_START' && fromExtensionPage(sender) && msg.tabId) { startRegion(msg.tabId).then(sendResponse); return true; }
  // 페이지 전체 번역은 비용이 드는 기능이라 확장 화면(팝업)이나 단축키에서만 켠다. 웹 페이지가 보낸 요청으로는 켜지 않는다
  if (msg.type === 'PAGE_TOGGLE' && fromExtensionPage(sender) && msg.tabId) { togglePage(msg.tabId).then(sendResponse); return true; }
  // 화면 범위 번역용 사진. 보내온 탭이 그 창에서 지금 보이는 탭일 때만 찍는다(다른 탭 화면을 넘겨주지 않게)
  if (msg.type === 'CAPTURE_TAB' && sender.tab) {
    if (!sender.tab.active) { sendResponse({ error: '이 탭이 화면에 보일 때만 찍을 수 있습니다.' }); return; }
    chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' })
      .then(async (dataUrl) => {
        // 찍는 사이에 다른 탭으로 바뀌었으면 그 화면은 넘기지 않는다
        const now = await chrome.tabs.get(sender.tab.id).catch(() => null);
        sendResponse(now?.active ? { dataUrl } : { error: '찍는 동안 탭이 바뀌었습니다. 다시 시도하세요.' });
      }, (e) => sendResponse({ error: `화면을 찍지 못했습니다. ${e.message || e}` }));
    return true;
  }
  if (msg.type === 'GET_SETTINGS') { loadSettings({ forTab: !!sender.tab }).then(sendResponse); return true; }
  if (msg.type === 'GET_STATE') { restored.then(() => sendResponse({ active })); return true; }
  // offscreen → 탭으로 자막/상태 중계
  if ((msg.type === 'CAPTION' || msg.type === 'STATUS') && msg.tabId && !sender.tab) {
    chrome.tabs.sendMessage(msg.tabId, msg).catch(() => {});
    // 음성 인식 서버와 연결이 끊기는 등 더 이어 갈 수 없는 오류면 실행 상태도 정리한다
    if (msg.type === 'STATUS' && msg.fatal) serial(async () => { await restored; if (active?.run === msg.run) await stop(); });
  }
  // 페이지 안 폴백 파이프라인이 더 이어 갈 수 없는 오류로 멈췄다
  if (msg.type === 'FALLBACK_DEAD' && sender.tab) {
    serial(async () => { await restored; if (active?.tabId === sender.tab.id && active.mode === 'fallback') setActive(null); });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => { serial(async () => { await restored; if (active?.tabId === tabId) await stop(); }); });

// 실행 중인 탭을 새로 고치거나 다른 페이지로 옮기면 페이지 쪽 상태(자막 파일 모드, 폴백 캡처)가 사라진다.
// 주소만 바뀌는 이동(SPA)은 페이지 쪽이 그대로라 건드리지 않는다
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'complete') return;
  serial(async () => {
    await restored;
    if (active?.tabId !== tabId) return;
    const alive = await chrome.tabs.sendMessage(tabId, { type: 'PING' }).catch(() => null);
    if (alive?.running) return;
    const { mode, run } = active;
    if (mode === 'offscreen') {
      // 탭 오디오는 계속 받고 있다. 새 페이지에 실행 중이라는 것과 언어만 알려 준다
      if (!(await ensureContent(tabId))) return;
      const s = await loadSettings({ forTab: true });
      chrome.tabs.sendMessage(tabId, { type: 'STATUS', status: 'listening', resume: true, run, topic: s.topic, sourceLang: s.sourceLang, targetLang: s.targetLang }).catch(() => {});
    } else if (mode === 'captions') {
      // 다른 사이트로 넘어갔으면 다시 켜지 않는다. 링크 하나로 사용자가 켜지 않은 사이트에서 번역(API 비용)이 돌지 않게 한다
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!active.origin || originOf(tab?.url) !== active.origin) {
        await stop();
        chrome.tabs.sendMessage(tabId, { type: 'NOTICE', text: '다른 사이트로 옮겨서 자막을 멈췄습니다. 이 페이지에서도 쓰려면 확장 아이콘을 눌러 다시 시작하세요.' }).catch(() => {});
        return;
      }
      await stop();
      const r = await start(tabId);
      if (!r.ok) chrome.tabs.sendMessage(tabId, { type: 'NOTICE', kind: 'error', text: `페이지가 다시 열려서 자막을 이어 가지 못했습니다. ${r.error}` }).catch(() => {});
    } else {
      await stop();
      chrome.tabs.sendMessage(tabId, { type: 'NOTICE', kind: 'error', text: '페이지를 새로 고쳐서 탭 오디오 공유가 끊겼습니다. 확장 아이콘을 눌러 자막을 다시 시작하세요.' }).catch(() => {});
    }
  });
});

// 화면 범위 번역을 시작한다. 확장을 다시 불러온 뒤 열린 탭이면 콘텐츠 스크립트부터 넣는다
async function startRegion(tabId) {
  if (!(await ensureContent(tabId))) return { ok: false, error: '이 페이지에서는 화면 번역을 쓸 수 없습니다. 브라우저 설정 화면이나 웹 스토어 같은 페이지는 확장이 손댈 수 없습니다.' };
  await chrome.tabs.sendMessage(tabId, { type: 'REGION_START' }).catch(() => {});
  return { ok: true };
}

// 페이지 전체 번역을 켜거나 끈다(page.js)
async function togglePage(tabId) {
  if (!(await ensureContent(tabId))) return { ok: false, error: '이 페이지에서는 페이지 번역을 쓸 수 없습니다. 브라우저 설정 화면이나 웹 스토어 같은 페이지는 확장이 손댈 수 없습니다.' };
  const r = await chrome.tabs.sendMessage(tabId, { type: 'PAGE_TOGGLE' }).catch(() => null);
  return { ok: !!r, on: !!r?.on };
}

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd === 'region-translate' || cmd === 'page-translate') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) (cmd === 'region-translate' ? startRegion : togglePage)(tab.id);
    return;
  }
  await restored;
  if (cmd === 'toggle-overlay' && active) chrome.tabs.sendMessage(active.tabId, { type: 'TOGGLE_OVERLAY' }).catch(() => {});
  // 기록 패널은 자막을 멈춘 뒤에도 다시 보려고 열 수 있어야 해서 현재 탭으로 보낸다
  if (cmd === 'toggle-panel') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }).catch(() => {});
  }
});
