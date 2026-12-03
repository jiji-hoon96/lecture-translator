// 직전 자막 수와 용어집은 설정 화면에 두지 않는다. 저장된 값이 없으면 4, glossary.json 을 쓴다
const fields = ['llmProvider', 'llmModel', 'llmBaseUrl', 'llmKey', 'topic', 'sourceLang', 'targetLang', 'sttProvider', 'localSttUrl', 'deepgramKey'];
// 받아쓰기 방식에 맞는 칸만 보인다
function paintStt() {
  const dg = document.getElementById('sttProvider').value === 'deepgram';
  document.getElementById('deepgramRow').hidden = !dg;
  document.getElementById('localSttRow').hidden = dg;
}
document.getElementById('sttProvider').onchange = paintStt;
for (const id of ['sourceLang', 'targetLang']) {
  const list = id === 'sourceLang' ? [Langs.AUTO, ...Langs.LANGS] : Langs.LANGS;
  document.getElementById(id).replaceChildren(...list.map((l) => new Option(l.code === 'auto' ? l.label : `${l.label} (${l.en})`, l.code)));
  document.getElementById(id).value = Langs.DEFAULT[id === 'sourceLang' ? 'source' : 'target'];
}
// 키는 storage.local 이 아니라 lib/secrets.js 의 IndexedDB 에 있다(웹 페이지 쪽 확장 코드가 읽지 못하게)
const keysReady = Secrets.migrate().catch(() => {});
(async () => {
  await keysReady;
  const s = { ...(await chrome.storage.local.get(null)), ...(await Secrets.get()) };
  fields.forEach((f) => { if (s[f] != null) document.getElementById(f).value = s[f]; });
  paintStt();
  // 예전의 「영어 원문」 체크박스를 끈 사람은 우리말 쪽으로 옮긴다. 켠 값(예전 기본값)은 새 기본값으로 둔다
  document.getElementById('termStyle').value = s.termStyle || (s.termsEnglish === false ? 'korean' : 'balanced');
  // 아직 번역 모델을 저장하지 않았으면 처음 쓰는 순서를 보여 준다
  document.getElementById('firstRun').hidden = !!s.llmModel;
  if (await Managed.load()) {
    document.getElementById('modelSection').hidden = true;
    document.getElementById('managedNote').hidden = false;
    document.getElementById('firstRun').hidden = true;
  }
})();
// 번역 설정이라 다음에 자막을 시작할 때부터 적용된다
document.getElementById('termStyle').onchange = (e) => chrome.storage.local.set({ termStyle: e.target.value });

document.getElementById('save').onclick = async () => {
  const out = {};
  // 팀 배포본에서는 숨긴 번역 모델 칸을 저장하지 않는다
  const skip = (await Managed.load()) ? Managed.FIELDS : [];
  fields.filter((f) => !skip.includes(f)).forEach((f) => (out[f] = document.getElementById(f).value.trim()));
  const secret = {};
  for (const k of Secrets.KEYS) if (k in out) { secret[k] = out[k]; delete out[k]; }
  await Secrets.set(secret);
  await chrome.storage.local.set(out);
  document.getElementById('saved').textContent = '저장됨';
  setTimeout(() => (document.getElementById('saved').textContent = ''), 2000);
};

// ── 강의 기록 목록과 SRT/Markdown 내보내기
async function paintSessions() {
  const { KEY_PREFIX } = Transcript;
  const all = await chrome.storage.local.get(null);
  const sessions = Object.keys(all).filter((k) => k.startsWith(KEY_PREFIX)).map((k) => all[k])
    .sort((a, b) => b.startedAt - a.startedAt);
  const list = document.getElementById('sessions');
  list.replaceChildren(...sessions.map(sessionItem));
  document.getElementById('noSessions').hidden = sessions.length > 0;
}
function sessionItem(s) {
  const li = document.createElement('li');
  const meta = document.createElement('div');
  meta.className = 'meta';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = s.title || s.url || '강의 기록';
  title.title = s.url || '';
  const sub = document.createElement('div');
  sub.className = 'sub';
  const mins = Math.round(((s.endedAt || s.startedAt + (s.rows.at(-1)?.t1 || 0)) - s.startedAt) / 60000);
  sub.textContent = `${new Date(s.startedAt).toLocaleString('ko-KR')} · ${mins}분 · ${s.rows.length}문장`;
  meta.append(title, sub);
  const btn = (label, onclick, cls) => {
    const b = document.createElement('button');
    b.textContent = label; b.onclick = onclick; if (cls) b.className = cls;
    return b;
  };
  li.append(meta,
    // BOM: 일부 플레이어가 BOM 없는 UTF-8 SRT의 한글을 깨뜨림
    btn('SRT', () => download(Transcript.fileName(s, 'srt'), '﻿' + Transcript.toSRT(s), 'application/x-subrip')),
    btn('Markdown', () => download(Transcript.fileName(s, 'md'), Transcript.toMarkdown(s), 'text/markdown')),
    btn('삭제', async () => {
      if (!confirm(`"${title.textContent}" 기록을 삭제할까요?`)) return;
      await chrome.storage.local.remove(Transcript.KEY_PREFIX + s.id);
      paintSessions();
    }, 'secondary'));
  return li;
}
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
paintSessions();
// 강의 중에 열어 두면 새 문장이 저장될 때마다 갱신
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some((k) => k.startsWith(Transcript.KEY_PREFIX))) paintSessions();
});

// ── 번역 사용량: 이 확장이 받은 토큰 수 + (LiteLLM 계열 게이트웨이면) 키 기준 누적 비용
const fmt = (n) => n.toLocaleString('ko-KR');
async function paintUsage() {
  const { [Usage.KEY]: usage } = await chrome.storage.local.get(Usage.KEY);
  const now = new Date();
  const weekAgo = new Date(now); weekAgo.setDate(now.getDate() - 6);
  const periods = [
    ['오늘', Usage.dayKey(now)],
    ['최근 7일', Usage.dayKey(weekAgo)],
    ['이번 달', Usage.dayKey(new Date(now.getFullYear(), now.getMonth(), 1))],
    ['전체', null],
  ];
  document.querySelector('#usage tbody').replaceChildren(...periods.map(([label, since]) => {
    const t = Usage.total(usage, since);
    const tr = document.createElement('tr');
    for (const v of [label, fmt(t.calls), fmt(t.input), fmt(t.output)]) {
      const td = document.createElement('td'); td.textContent = v; tr.append(td);
    }
    return tr;
  }));
  const models = Object.entries(Usage.total(usage).byModel);
  document.getElementById('usageModels').textContent = models.length
    ? '모델별 전체: ' + models.map(([m, t]) => `${m} ${fmt(t.input)} / ${fmt(t.output)}`).join(' · ')
    : '';
}

// LiteLLM 게이트웨이는 GET /key/info 로 이 키의 누적 비용(spend, 달러)을 돌려준다.
// 키 하나를 IDE 등 다른 도구와 같이 쓰면 그 사용분도 합쳐진 값이다.
async function paintGatewaySpend() {
  const out = document.getElementById('gatewaySpend');
  await keysReady;
  const s = { ...(await chrome.storage.local.get(['llmBaseUrl'])), ...(await Secrets.get()), ...(await Managed.load()) };
  if (!s.llmBaseUrl || !s.llmKey) { out.textContent = '게이트웨이 비용: Base URL 과 API 키를 저장하면 조회합니다.'; return; }
  out.textContent = '게이트웨이 비용 조회 중…';
  const base = s.llmBaseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const r = await fetch(base + '/key/info', { headers: { authorization: `Bearer ${s.llmKey}` }, redirect: 'error', credentials: 'omit' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const info = (await r.json())?.info;
    if (typeof info?.spend !== 'number') throw new Error('응답에 spend 없음');
    const budget = typeof info.max_budget === 'number' ? ` / 한도 $${info.max_budget}` : '';
    out.textContent = `게이트웨이 기준 이 키의 누적 비용: $${info.spend.toFixed(4)}${budget}`;
  } catch (e) {
    out.textContent = `게이트웨이 비용을 조회하지 못했습니다 (${e.message}). 이 게이트웨이가 /key/info 를 지원하지 않을 수 있습니다.`;
  }
}

paintUsage();
paintGatewaySpend();
document.getElementById('refreshSpend').onclick = paintGatewaySpend;
document.getElementById('resetUsage').onclick = async () => {
  if (!confirm('이 브라우저에 모은 토큰 기록을 지울까요? 게이트웨이 비용에는 영향이 없습니다.')) return;
  await chrome.storage.local.remove(Usage.KEY);
  paintUsage();
};
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes[Usage.KEY]) paintUsage(); });

// 연결 시험: 팀 배포본이면 zip 의 설정으로, 아니면 화면에 입력한 값으로 짧은 요청을 보낸다
document.getElementById('test').onclick = async (e) => {
  const out = document.getElementById('testResult');
  const managed = await Managed.load();
  const v = (f) => managed?.[f] ?? document.getElementById(f).value.trim();
  const cfg = { provider: v('llmProvider'), baseUrl: v('llmBaseUrl'), apiKey: v('llmKey'), model: v('llmModel') };
  out.className = 'hint';
  if (!cfg.model) { out.textContent = '모델 이름을 먼저 입력하세요.'; out.classList.add('fail'); return; }
  e.target.disabled = true;
  out.textContent = '연결하는 중…';
  try {
    const tr = new Translator(cfg);
    const { ms } = await tr.ping();
    // 화면 범위 번역은 모델이 이미지를 직접 읽는다. 이미지를 받는 모델인지 같이 본다
    const vision = await visionNote(tr);
    // 웹 페이지 안의 번역(자막 파일 모드, 설명, 요약)은 서비스 워커가 키를 붙여 대신 보낸다. 그 경로도 시험한다.
    // 서비스 워커는 저장된 설정을 쓰므로, 화면 값이 저장 값과 다르면 저장하라고 알린다
    const saved = { ...(await chrome.storage.local.get(Managed.FIELDS)), ...(await Secrets.get()), ...(managed || {}) };
    const unsaved = !managed && ['llmProvider', 'llmBaseUrl', 'llmKey', 'llmModel'].some((f) => (saved[f] || '') !== (v(f) || ''));
    if (unsaved) {
      out.textContent = `연결됐습니다. ${cfg.model} 이 ${ms}ms 만에 응답했습니다. 웹 페이지 안에서도 이 설정을 쓰려면 「설정 저장」을 누르세요. ${vision}`;
      out.classList.add('ok');
      return;
    }
    const viaWorker = await pingViaWorker(cfg);
    if (viaWorker.ok) {
      out.textContent = `연결됐습니다. ${cfg.model} 이 ${ms}ms 만에 응답했고, 웹 페이지 안에서 보내는 번역 요청도 통과했습니다. ${vision}`;
      out.classList.add('ok');
    } else {
      out.textContent = `확장 설정 화면에서는 연결됐지만, 웹 페이지 안에서 보내는 번역 요청이 실패했습니다. ${viaWorker.why}`;
      out.classList.add('fail');
    }
  } catch (err) {
    const m = String(err.message || err);
    const why = /LLM 401|LLM 403/.test(m) ? 'API 키가 맞지 않거나 권한이 없습니다.'
      : /LLM 404/.test(m) ? '모델 이름이나 Base URL 을 확인하세요.'
      : /LLM 429/.test(m) ? '요청 한도나 예산을 넘었습니다.'
      : /Failed to fetch|NetworkError/.test(m) ? 'Base URL 에 접속하지 못했습니다. 주소와 네트워크를 확인하세요.'
      : '';
    out.textContent = `연결하지 못했습니다. ${why} (${m.slice(0, 160)})`;
    out.classList.add('fail');
  } finally { e.target.disabled = false; }
};

// 글자 하나를 그린 그림을 보내 모델이 읽는지 본다. 실패해도 연결 시험 자체는 성공으로 둔다
async function visionNote(tr) {
  const word = 'LEMON';
  const c = document.createElement('canvas');
  c.width = 240; c.height = 80;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#000'; g.font = 'bold 44px sans-serif'; g.textBaseline = 'middle';
  g.fillText(word, 24, 42);
  try {
    return (await tr.pingImage(c.toDataURL('image/png'), word))
      ? '이미지도 읽어서 화면 일부 번역을 쓸 수 있습니다.'
      : '이미지를 보냈지만 글자를 읽지 못했습니다. 화면 일부 번역이 잘 안 될 수 있습니다.';
  } catch (e) {
    return `이 모델은 이미지를 받지 않아 화면 일부 번역을 쓸 수 없습니다. (${String(e.message || e).slice(0, 100)})`;
  }
}

// 페이지 쪽 번역 경로(서비스 워커의 LLM_FETCH)로 짧은 요청을 하나 보낸다. 키는 서비스 워커가 붙인다
async function pingViaWorker(cfg) {
  const anthropic = cfg.provider === 'anthropic';
  const base = (cfg.baseUrl || (anthropic ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  const url = anthropic ? base.replace(/\/v1$/, '') + '/v1/messages' : base + '/chat/completions';
  const body = anthropic
    ? { model: cfg.model, max_tokens: 5, system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }] }
    : { model: cfg.model, max_tokens: 5, messages: [{ role: 'system', content: 'Reply with the single word OK.' }, { role: 'user', content: 'ping' }] };
  const headers = { 'content-type': 'application/json', ...(anthropic ? { 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } : {}) };
  const r = await chrome.runtime.sendMessage({ type: 'LLM_FETCH', url, init: { method: 'POST', headers, body: JSON.stringify(body) } }).catch((e) => ({ error: String(e.message || e) }));
  if (r?.ok) return { ok: true };
  const why = r?.error === '허용되지 않은 번역 주소' ? 'Base URL 이 저장된 설정과 맞지 않습니다. 다시 저장해 보세요.'
    : r?.status === 401 || r?.status === 403 ? '저장된 API 키가 맞지 않습니다.'
    : r?.status ? `HTTP ${r.status}` : (r?.error || '서비스 워커가 응답하지 않았습니다. 확장을 다시 불러오세요.');
  return { ok: false, why };
}
