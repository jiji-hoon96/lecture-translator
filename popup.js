// 명령 팔레트 형태의 팝업. 검색창에 포커스가 있고, ↑↓ 로 고르고 Enter 로 실행한다.
// 검색은 명령과 지난 강의 기록을 함께 거른다. 지난 강의를 고르면 그 강의 페이지를 새 탭으로 연다
const $ = (id) => document.getElementById(id);
const q = $('q'), list = $('list'), note = $('note'), run = $('run'), runLabel = $('runLabel'), statusEl = $('status');
const isMac = navigator.platform.includes('Mac');
const ICON = {
  play: '<path d="M8 5.5v13l10-6.5z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>',
  panel: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  captions: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M13 15h4M7 11h10"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  page: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2.5"/>',
};
const svg = (name) => `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;
const MODE = { offscreen: '탭 음성 인식', fallback: '탭 오디오 공유', captions: '사이트 자막 파일 번역' };

let active = null; // background 의 실행 상태 { tabId, mode }
let tabId = null; // 팝업을 연 탭
const elsewhere = () => !!active && active.tabId != null && active.tabId !== tabId; // 다른 탭에서 실행 중
let busy = false;
let sessions = [];
let items = [];
let sel = 0;

async function currentTab() { return (await chrome.tabs.query({ active: true, currentWindow: true }))[0]; }
async function sendToTab(type) {
  const tab = await currentTab();
  if (tab) chrome.tabs.sendMessage(tab.id, { type }).catch(() => {});
  window.close();
}

// 팝업이 닫혀야 화면을 고를 수 있다. 서비스 워커에 맡기고 바로 닫는다
async function startRegion() {
  const tab = await currentTab();
  if (tab) chrome.runtime.sendMessage({ type: 'REGION_START', tabId: tab.id }).catch(() => {});
  window.close();
}

// 페이지 전체 번역을 켜거나 끈다. 결과는 페이지 왼쪽 아래 막대에 보인다
async function togglePage() {
  const tab = await currentTab();
  if (tab) chrome.runtime.sendMessage({ type: 'PAGE_TOGGLE', tabId: tab.id }).catch(() => {});
  window.close();
}

function commands() {
  const on = !!active;
  return [
    on && elsewhere()
      ? { id: 'toggle', title: '이 탭에서 자막 시작', sub: '다른 탭에서 켜 둔 자막은 끄고 이 탭으로 옮깁니다', icon: 'play', primary: true, run: startCaptions }
      : on
      ? { id: 'toggle', title: '자막 중지', sub: MODE[active.mode] || '', icon: 'stop', primary: true, stop: true, run: stopCaptions }
      : { id: 'toggle', title: '자막 시작', sub: '자막 파일이 있으면 그것을, 없으면 음성을 인식합니다', icon: 'play', primary: true, run: startCaptions },
    { id: 'region', title: '화면 일부 번역', sub: '슬라이드나 코드 범위를 끌어서 고르면 번역합니다', icon: 'crop', keys: ['Alt', 'S'], run: startRegion },
    { id: 'page', title: '페이지 전체 번역 켜기·끄기', sub: '글 단락마다 번역을 원문 아래에 붙입니다', icon: 'page', keys: ['Alt', 'P'], run: togglePage },
    { id: 'panel', title: '강의 기록 열기·닫기', icon: 'panel', keys: ['Alt', 'L'], run: () => sendToTab('TOGGLE_PANEL') },
    on && !elsewhere() && { id: 'overlay', title: '자막 숨기기·보이기', icon: 'captions', keys: ['Alt', 'T'], run: () => sendToTab('TOGGLE_OVERLAY') },
    { id: 'options', title: '설정 열기', sub: '번역 모델, 강의 주제, 기록 내보내기', icon: 'gear', run: () => { chrome.runtime.openOptionsPage(); window.close(); } },
  ].filter(Boolean);
}

function sessionItem(s) {
  const d = new Date(s.startedAt);
  return {
    id: 's' + s.id, title: s.title || s.url || '강의 기록', icon: 'clock',
    sub: `${d.getMonth() + 1}월 ${d.getDate()}일 · ${s.rows.length}문장`,
    actionLabel: '강의 열기',
    run: () => { if (s.url) chrome.tabs.create({ url: s.url }); window.close(); },
  };
}

function render() {
  const term = q.value.trim().toLowerCase();
  const match = (it) => !term || `${it.title} ${it.sub || ''}`.toLowerCase().includes(term);
  const cmds = commands().filter(match);
  const recent = sessions.map(sessionItem).filter(match).slice(0, term ? 8 : 4);
  items = [...cmds, ...recent];
  sel = Math.min(sel, Math.max(0, items.length - 1));

  const frag = document.createDocumentFragment();
  const section = (text) => { const el = document.createElement('div'); el.className = 'section'; el.setAttribute('role', 'presentation'); el.textContent = text; frag.append(el); };
  const row = (it, i) => {
    const el = document.createElement('div');
    el.className = 'item';
    el.id = 'opt-' + i;
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', String(i === sel));
    if (it.primary) el.dataset.primary = '';
    if (it.stop) el.dataset.stop = '';
    el.innerHTML = `<span class="icon">${svg(it.icon)}</span><span class="label"><div class="title"></div><div class="sub"></div></span>`;
    el.querySelector('.title').textContent = it.title;
    const sub = el.querySelector('.sub');
    if (it.sub) sub.textContent = it.sub; else sub.remove();
    if (it.keys) {
      const k = document.createElement('span');
      k.className = 'keys';
      k.innerHTML = it.keys.map((x) => `<kbd>${x === 'Alt' && isMac ? '⌥' : x}</kbd>`).join('');
      el.append(k);
    }
    el.onmousemove = () => { if (sel !== i) { sel = i; paintSelection(); } };
    el.onclick = () => { sel = i; execute(); };
    frag.append(el);
  };
  if (cmds.length) section('명령');
  cmds.forEach((it, i) => row(it, i));
  if (recent.length) section('지난 강의');
  recent.forEach((it, i) => row(it, cmds.length + i));
  if (!items.length) {
    const el = document.createElement('div');
    el.className = 'empty';
    el.textContent = `'${q.value.trim()}' 와 맞는 명령이나 강의가 없습니다`;
    frag.append(el);
  }
  list.replaceChildren(frag);
  paintSelection();
}

function paintSelection() {
  list.querySelectorAll('.item').forEach((el, i) => el.setAttribute('aria-selected', String(i === sel)));
  const it = items[sel];
  q.setAttribute('aria-activedescendant', it ? 'opt-' + sel : '');
  runLabel.textContent = busy ? '시작 중…' : it ? it.actionLabel || it.title : '실행';
  run.disabled = busy || !it;
  list.querySelector(`#opt-${sel}`)?.scrollIntoView({ block: 'nearest' });
}

function setStatus(state, text) { statusEl.dataset.state = state; statusEl.textContent = text; }
function setNote(text, error = false) { note.textContent = text; note.classList.toggle('error', error); }
function setAlert(text) { const a = $('alert'); a.textContent = text || ''; a.hidden = !text; }

function paintState() {
  if (active && elsewhere()) {
    setStatus('idle', '다른 탭에서 실행 중');
    setNote('자막은 다른 탭에서 켜져 있습니다');
  } else if (active) {
    setStatus('live', active.mode === 'captions' ? '번역 중' : '듣는 중');
    setNote(active.mode === 'fallback' ? '페이지 오른쪽 위 버튼을 눌러 탭 오디오를 공유하세요.' : `모드: ${MODE[active.mode] || '탭 음성 인식'}`);
  } else {
    setStatus('idle', '대기');
    setNote('↑↓ 로 고르고 Enter 로 실행');
  }
  render();
}

async function startCaptions() {
  busy = true; paintSelection();
  let r;
  try {
    const tab = await currentTab();
    r = await chrome.runtime.sendMessage({ type: 'START', tabId: tab.id });
  } catch (e) {
    r = { ok: false, error: `확장과 연결하지 못했습니다. 확장을 다시 불러온 뒤 시도하세요. (${e.message || e})` };
  } finally { busy = false; }
  if (!r?.ok) { active = null; render(); setStatus('error', '시작하지 못함'); setNote('다시 시작하려면 Enter', false); setAlert(r?.error || '자막을 시작하지 못했습니다.'); return; }
  setAlert('');
  active = { mode: r.mode, tabId };
  paintState();
}
async function stopCaptions() {
  await chrome.runtime.sendMessage({ type: 'STOP' });
  active = null;
  paintState();
}
function execute() { if (!busy) items[sel]?.run(); }

q.addEventListener('input', () => { sel = 0; render(); });
q.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); sel = (sel + 1) % Math.max(items.length, 1); paintSelection(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); sel = (sel - 1 + items.length) % Math.max(items.length, 1); paintSelection(); }
  // 한글 조합 중의 Enter·Esc 는 글자를 확정하는 키라서 명령으로 쓰지 않는다
  else if (e.isComposing || e.keyCode === 229) return;
  else if (e.key === 'Enter') { e.preventDefault(); execute(); }
  else if (e.key === 'Escape' && q.value) { e.preventDefault(); q.value = ''; sel = 0; render(); }
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); chrome.runtime.openOptionsPage(); window.close(); }
});
run.onclick = execute;

(async () => {
  const [{ active: a } = {}, all] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => ({})),
    chrome.storage.local.get(null),
  ]);
  active = a || null;
  tabId = (await currentTab())?.id ?? null;
  sessions = Object.keys(all).filter((k) => k.startsWith('transcript:')).map((k) => all[k])
    .filter((s) => s?.rows?.length).sort((x, y) => y.startedAt - x.startedAt);
  paintState();
  q.focus();
})();
