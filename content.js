// 페이지 쪽: 자막 오버레이 렌더링 + (tabCapture가 안 될 때) getDisplayMedia 폴백 캡처.
(() => {
  // 시작할 때 background 가 이 스크립트를 다시 넣을 수 있어서 두 번 돌지 않게 막는다.
  // 확장을 다시 불러오면 이전 스크립트는 남아 있어도 chrome.runtime 이 끊기므로, 살아 있는 인스턴스가 있을 때만 막는다
  // 페이지가 같은 이름의 요소(id="__ltAlive")를 넣어도 함수가 아니면 무시한다
  if (typeof globalThis.__ltAlive === 'function' && globalThis.__ltAlive()) return;
  globalThis.__ltAlive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  // 끊긴 이전 인스턴스가 남긴 자막과 패널은 지운다(같은 id 가 둘이 되지 않게)
  for (const id of ['lt-overlay', 'lt-panel', 'lt-panel-btn', 'lt-fallback-btn', 'lt-hide-yt-cc']) document.getElementById(id)?.remove();
  let box, viewEl, trackEl, liveEl, statusEl, fallbackBtn;
  // 키 처리. lib/keyguard.js 가 페이지보다 먼저 키를 가로채면 __ltKeys 로 여기를 부르고,
  // 가드가 없을 때(확장을 다시 불러와 나중에 넣은 경우 등)는 요소에 단 리스너가 그대로 받는다. 둘 중 한쪽만 돈다
  const keyHandlers = [];
  function onKey(el, fn) {
    keyHandlers.push({ el, fn });
    el.addEventListener('keydown', fn);
  }
  globalThis.__ltKeys = (e) => {
    if (e.type !== 'keydown') return;
    for (const h of keyHandlers) if (h.el.isConnected && h.el.contains(e.target)) h.fn(e);
  };
  let shown = new Set(); // 화면에 붙인 문장 id
  let pending = null; // 번역을 기다리는 발화 { id, en }. 아직 확정 전이면 id 는 null
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let fallbackPipeline = null;
  let hidden = false;
  let session = null; // 현재(또는 방금 끝난) 강의 기록. 중지 뒤에 도착하는 번역도 받아야 해서 바로 비우지 않음
  let saveTimer = null;
  let showEnglish = false; // 설정의 「영어 원문도 보기」. 기본은 한국어만
  let look = {}; // 설정의 글자 크기(subFont)·박스 너비(subWidth)·보이는 줄 수(subLines)
  const LOOK_KEYS = ['showEnglish', 'subFont', 'subWidth', 'subLines'];

  // 기록 패널: 확정 문장을 영상 시각과 함께 목록으로 쌓고, 재생 위치의 문장을 강조. 줄을 누르면 그 시점으로 이동
  let panel, panelList, panelBtn;
  let panelOpen = false;
  const panelRows = new Map(); // 문장 id → 패널 줄 요소
  let currentEl = null;
  let userScrollAt = 0; // 사용자가 목록을 직접 스크롤한 시각. 잠시 자동 스크롤을 멈춤
  let forceScroll = false; // 현재 줄이 그대로여도 한 번은 스크롤 (패널을 열 때, 줄을 눌러 이동할 때)
  let video = null;
  const SEEK_LEAD_S = 1; // 기록된 시작 시각은 STT 지연만큼 늦으므로 이동할 때 조금 앞에서 시작
  let langs = { source: 'en', target: 'ko' }; // 강의 언어와 자막 언어. 시작할 때 설정에서 받는다
  const setLangs = (o) => { if (o?.sourceLang) langs.source = o.sourceLang; if (o?.targetLang) langs.target = o.targetLang; };
  let srcShown = null; // 지금 보이는 원문의 언어 코드. 원문 버튼 이름에 쓴다
  const setSrcShown = (code) => { const c = code ? String(code).split(/[-_]/)[0].toLowerCase() : null; if (c === srcShown) return; srcShown = c; paintTools(); };
  let listening = false; // 음성 인식 자막이 켜져 있는지(자막 파일 모드는 cap 으로 따로 본다)
  let recentSessions = []; // 닫은 세션 몇 개. 늦게 도착한 번역을 그 세션에 채운다(실행 id 와 문장 id 로 찾음)
  let runId = null; // 지금 음성 인식 실행의 id. background 가 정해 STATUS 와 모든 CAPTION 에 싣는다

  chrome.storage.local.get('panelOpen').then((s) => { panelOpen = !!s.panelOpen; if (panel) setPanelOpen(panelOpen, false); });
  chrome.storage.local.get(LOOK_KEYS).then((s) => { ({ showEnglish = false, ...look } = s); applyMode(); });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'local' || !LOOK_KEYS.some((k) => c[k])) return;
    for (const k of LOOK_KEYS) if (c[k]) k === 'showEnglish' ? (showEnglish = !!c[k].newValue) : (look[k] = c[k].newValue);
    applyMode();
  });

  function ensureOverlay() {
    if (box) return;
    box = document.createElement('div');
    box.id = 'lt-overlay';
    // 키보드로도 도구 막대에 닿도록 박스 자체가 Tab 으로 들어올 수 있다(들어오면 막대가 나타난다)
    box.tabIndex = 0;
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', '번역 자막. Tab 으로 자막 도구');
    const alt = navigator.platform.includes('Mac') ? '⌥' : 'Alt+';
    box.innerHTML = `
      <div class="lt-bar" role="toolbar" aria-label="자막 도구">
        <span class="lt-grip" title="끌어서 옮기기 · 두 번 누르면 원래 자리">${ICONS.grip}</span>
        <button type="button" class="lt-en-toggle" aria-pressed="false" title="영어 원문 같이 보기">EN</button>
        <span class="lt-sep"></span>
        <button type="button" data-font="-1" aria-label="글자 작게">${ICONS.minus}</button>
        <span class="lt-fontsize" aria-live="polite"></span>
        <button type="button" data-font="1" aria-label="글자 크게">${ICONS.plus}</button>
        <span class="lt-sep"></span>
        <button type="button" class="lt-panel-toggle" title="강의 기록 (${alt}L)">기록 <kbd>${alt}L</kbd></button>
        <button type="button" class="lt-gear" aria-label="표시 설정" aria-expanded="false" title="표시 설정">${ICONS.more}</button>
        <button type="button" class="lt-hide" aria-label="자막 숨기기" title="자막 숨기기 (${alt}T 로 다시 보기)">${ICONS.eyeOff}</button>
        <div class="lt-menu" role="group" aria-label="표시 설정" hidden>
          ${LOOK_STEPS.filter(([k]) => k !== 'subFont').map(([k, label]) => `<div class="lt-step" data-k="${k}"><span>${label}</span><button type="button" data-d="-1" aria-label="${label} 줄이기">${ICONS.minus}</button><output></output><button type="button" data-d="1" aria-label="${label} 늘리기">${ICONS.plus}</button></div>`).join('')}
          <button type="button" class="lt-reset">위치와 크기 기본값으로</button>
        </div>
      </div>
      <div class="lt-status" role="status"></div>
      <div class="lt-view"><div class="lt-track"></div></div>
      <div class="lt-live"></div>
      <div class="lt-sr" aria-live="polite" aria-atomic="true"></div>`;
    viewEl = box.querySelector('.lt-view');
    trackEl = box.querySelector('.lt-track');
    liveEl = box.querySelector('.lt-live');
    statusEl = box.querySelector('.lt-status');
    shown = new Set();
    setupTools();
    applyMode();
    // 숨겨 둔 상태면 새로 만든 박스도 숨긴다(Alt+T 한 번이 헛돌지 않게)
    if (hidden) box.style.display = 'none';
    isolateEvents(box);
    // 자막 줄을 누르거나 끌 때 박스가 포커스를 가져가지 않게 한다(끄는 동작은 pointer 이벤트라 영향 없음)
    box.addEventListener('mousedown', (e) => { if (!e.target.closest('button, input')) e.preventDefault(); });
    uiRoot().appendChild(box);
    makeDraggable(box);
    restoreOverlayPos();
    ensurePanel();
    updateAvoid();
  }
  // 전체화면 요소가 <video> 자체면 자식을 그리지 않으므로 그때는 body 에 둔다(전체화면 위에는 안 보임)
  function uiRoot() {
    const fs = document.fullscreenElement;
    return !fs || fs instanceof HTMLMediaElement ? document.body : fs;
  }
  document.addEventListener('fullscreenchange', () => {
    const root = uiRoot();
    for (const el of [box, panel, panelBtn]) if (el) root.appendChild(el);
    forceScroll = true; // 다시 붙이면 목록 스크롤 위치가 초기화된다
  });

  // ── 영상 찾기: 재생 중인 것을 우선, 그다음 화면에서 가장 큰 <video>. 열린 shadow DOM 안도 본다.
  // iframe 안의 영상은 찾지 못한다(content script 가 최상위 프레임에서만 돈다)
  const videoArea = (v) => { const r = v.getBoundingClientRect(); return r.width * r.height; };
  function allVideos() {
    const found = [...document.querySelectorAll('video')];
    if (found.length) return found;
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (!el.shadowRoot) continue;
        found.push(...el.shadowRoot.querySelectorAll('video'));
        walk(el.shadowRoot);
      }
    };
    walk(document);
    return found;
  }
  function useVideo(v) {
    if (v === video) return;
    video?.removeEventListener('timeupdate', syncPanel);
    video?.removeEventListener('seeked', syncPanel);
    video = v;
    video?.addEventListener('timeupdate', syncPanel);
    video?.addEventListener('seeked', syncPanel);
  }
  function findVideo() {
    // 숨겨진(크기 0) 요소를 붙잡고 있으면 다시 찾는다. 광고나 미리보기 영상이 남아 있는 플레이어 대비
    if (video?.isConnected && videoArea(video) > 0) return video;
    let best = null, bestScore = 0;
    for (const v of allVideos()) {
      const score = videoArea(v) * (v.paused ? 1 : 4);
      if (score > bestScore) { best = v; bestScore = score; }
    }
    useVideo(best);
    return video;
  }
  // 화면에 보이는 영상이 재생을 시작하면 그 영상을 따른다
  document.addEventListener('play', (e) => {
    if (panel && e.target instanceof HTMLVideoElement && videoArea(e.target) > 0) useVideo(e.target);
  }, true);

  // ── 기록 패널
  function ensurePanel() {
    if (panel) return;
    panel = document.createElement('div');
    panel.id = 'lt-panel';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', '강의 기록');
    panel.innerHTML = `
      <div class="lt-panel-head">
        <span class="lt-search-icon">${ICONS.search}</span>
        <input class="lt-search" type="text" placeholder="기록에서 찾기" aria-label="기록에서 찾기" spellcheck="false" autocomplete="off">
        <button type="button" class="lt-bm-filter" aria-pressed="false" aria-label="북마크만 보기" title="북마크만 보기">${ICONS.bookmark}</button>
        <button type="button" class="lt-panel-close" aria-label="강의 기록 닫기" title="닫기 (Alt+L)">${ICONS.close}</button>
      </div>
      <div class="lt-panel-note">이 페이지에서 영상을 찾지 못해 재생 위치 강조와 클릭 이동이 꺼져 있습니다. 영상이 다른 프레임(iframe) 안에 있으면 이렇게 됩니다.</div>
      <div class="lt-panel-list" tabindex="-1"></div>
      <div class="lt-panel-empty"><strong>아직 기록이 없습니다</strong>자막을 시작하면 확정된 문장이 여기에 쌓입니다. 문장을 누르면 영상이 그 위치로 갑니다.</div>
      <div class="lt-panel-nomatch"></div>
      <div class="lt-summary" hidden>
        <div class="lt-summary-head">
          <button type="button" class="lt-summary-back">${ICONS.back} 기록</button>
          <span class="lt-summary-title">요약 노트</span>
          <button type="button" class="lt-summary-redo" title="요약 노트 다시 만들기">다시 만들기</button>
          <button type="button" class="lt-summary-copy">복사</button>
        </div>
        <div class="lt-summary-body"></div>
      </div>
      <div class="lt-panel-foot">
        <span class="lt-count"></span>
        <button type="button" class="lt-summarize">${ICONS.spark} 요약 노트</button>
        <button type="button" class="lt-export" title="요약, 북마크, 전체 기록을 Markdown 파일로 저장">Markdown 저장</button>
      </div>`;
    panelList = panel.querySelector('.lt-panel-list');
    panel.querySelector('.lt-panel-close').onclick = () => { setPanelOpen(false); panelBtn.focus(); };
    const markUserScroll = () => (userScrollAt = Date.now());
    panelList.addEventListener('wheel', markUserScroll, { passive: true });
    panelList.addEventListener('touchmove', markUserScroll, { passive: true });
    panelList.addEventListener('pointerdown', markUserScroll); // 스크롤바 드래그
    onKey(panelList, (e) => {
      const el = e.target.closest?.('.lt-row');
      if (el && e.target === el && (e.key === 'Enter' || e.key === ' ') && !e.isComposing) { e.preventDefault(); seekTo(el); return; }
      markUserScroll();
    });
    panelList.addEventListener('click', (e) => {
      const el = e.target.closest('.lt-row');
      if (!el) return;
      if (e.target.closest('.lt-act-bm')) toggleBookmark(el);
      else if (e.target.closest('.lt-act-explain')) explainRow(el);
      else if (!e.target.closest('.lt-explain')) seekTo(el);
    });
    setupPanelTools();
    panelBtn = document.createElement('button');
    panelBtn.type = 'button';
    panelBtn.id = 'lt-panel-btn';
    panelBtn.textContent = '기록';
    panelBtn.title = '강의 기록 (Alt+L)';
    panelBtn.setAttribute('aria-controls', 'lt-panel');
    panelBtn.onclick = () => { setPanelOpen(true); panel.querySelector('.lt-panel-close').focus(); };
    makePanelMovable();
    isolateEvents(panel);
    isolateEvents(panelBtn);
    uiRoot().append(panel, panelBtn);
    restorePanelRect();
    setPanelOpen(panelOpen, false);
  }
  function seekTo(el) {
    const v = findVideo();
    if (!v || el.dataset.vt0 === '') return;
    // 자막 파일 모드의 시각은 정확하므로 앞당기지 않는다
    v.currentTime = Math.max(0, Number(el.dataset.vt0) - (cap ? 0 : SEEK_LEAD_S));
    userScrollAt = 0;
    forceScroll = true;
  }
  // persist=false 는 화면만 맞출 때. 저장은 사용자가 직접 열고 닫을 때만 한다
  function setPanelOpen(open, persist = true) {
    panelOpen = open;
    if (panel) {
      panel.classList.toggle('lt-open', open);
      panelBtn.classList.toggle('lt-open', open);
      panelBtn.setAttribute('aria-expanded', String(open));
      if (open) { userScrollAt = 0; forceScroll = true; syncPanel(); }
      updateAvoid();
    }
    // 확장을 다시 불러온 뒤 남은 옛 스크립트에서는 chrome.storage 접근이 바로 예외를 던진다. 화면 토글은 그 전에 끝낸다
    if (persist) try { chrome.storage.local.set({ panelOpen: open }).catch(() => {}); } catch {}
  }

  // 머리줄을 끌어 옮기고, 오른쪽 아래 모서리로 크기를 바꾼다(CSS resize). 위치와 크기는 기억한다
  function makePanelMovable() {
    const head = panel.querySelector('.lt-panel-head');
    let sx, sy, ox, oy, drag = false;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button, input')) return;
      drag = true; sx = e.clientX; sy = e.clientY;
      const r = panel.getBoundingClientRect(); ox = r.left; oy = r.top;
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      placePanel(ox + e.clientX - sx, oy + e.clientY - sy);
    });
    const end = () => { if (drag) { drag = false; savePanelRect(); updateAvoid(); } };
    head.addEventListener('pointerup', end);
    // 터치에서 스크롤로 넘어가거나 창이 포커스를 잃으면 pointerup 없이 끝난다. 끌기 상태가 남지 않게 같이 정리한다
    head.addEventListener('pointercancel', end);
    head.addEventListener('lostpointercapture', end);
    let t;
    new ResizeObserver(() => {
      if (!panel.classList.contains('lt-open')) return;
      updateAvoid();
      clearTimeout(t); t = setTimeout(savePanelRect, 400);
    }).observe(panel);
  }
  function placePanel(left, top) {
    const r = panel.getBoundingClientRect();
    panel.style.left = Math.min(Math.max(0, left), Math.max(0, innerWidth - r.width)) + 'px';
    panel.style.top = Math.min(Math.max(0, top), innerHeight - 48) + 'px';
    panel.style.right = 'auto';
  }
  function savePanelRect() {
    const r = panel.getBoundingClientRect();
    const rect = { width: Math.round(r.width), height: Math.round(r.height) };
    if (panel.style.left) Object.assign(rect, { left: Math.round(r.left), top: Math.round(r.top) });
    try { chrome.storage.local.set({ panelRect: rect }).catch(() => {}); } catch {}
  }
  function restorePanelRect() {
    chrome.storage.local.get('panelRect').then(({ panelRect: r }) => {
      if (!r || !panel) return;
      if (r.width) panel.style.width = Math.min(r.width, innerWidth - 24) + 'px';
      if (r.height) panel.style.height = Math.min(r.height, innerHeight - 24) + 'px';
      if (r.left != null) placePanel(r.left, r.top);
      updateAvoid();
    }).catch(() => {});
  }
  // 패널이 오른쪽에 열려 있으면 자막 박스가 그 왼쪽 공간 안에서 가운데 오게 한다
  function updateAvoid() {
    if (!box) return;
    let avoid = 0;
    if (panel?.classList.contains('lt-open')) {
      const r = panel.getBoundingClientRect();
      if (r.left > innerWidth / 2) avoid = innerWidth - r.left + 12;
    }
    box.style.setProperty('--lt-avoid', avoid + 'px');
  }
  // 창을 줄이면 끌어 둔 자막 박스와 패널이 화면 밖에 남는다. 크기가 바뀔 때 화면 안으로 다시 들인다
  addEventListener('resize', () => {
    updateAvoid();
    if (box?.style.left) { const r = box.getBoundingClientRect(); placeOverlay(r.left, r.top); }
    if (panel?.style.left) { const r = panel.getBoundingClientRect(); placePanel(r.left, r.top); }
  });

  // ── 기록 패널 도구: 검색, 북마크, 쉽게 다시 설명, 요약 노트, Markdown 저장
  let bmOnly = false;
  const panelSearch = () => panel?.querySelector('.lt-search');
  const filtering = () => !!(panelSearch()?.value.trim() || bmOnly);
  const rowOf = (el) => session?.rows.find((r) => String(r.id) === el.dataset.id);
  function setupPanelTools() {
    const input = panelSearch();
    // 페이지의 단축키(YouTube 의 k, f, 숫자 키 등)는 패널 전체에서 막는다(isolateEvents)
    input.addEventListener('input', applyFilter);
    onKey(input, (e) => {
      // 한글을 조합하는 중의 Enter·Esc 는 글자를 확정하는 키라서 명령으로 쓰지 않는다
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); if (input.value) { input.value = ''; applyFilter(); } else { setPanelOpen(false); panelBtn.focus(); } }
      if (e.key === 'Enter') { const first = [...panelList.children].find((el) => !el.hidden); if (first) { seekTo(first); first.focus(); } }
    });
    const bm = panel.querySelector('.lt-bm-filter');
    bm.onclick = () => { bmOnly = !bmOnly; bm.setAttribute('aria-pressed', String(bmOnly)); applyFilter(); };
    panel.querySelector('.lt-summarize').onclick = () => openSummary(false);
    panel.querySelector('.lt-summary-redo').onclick = () => openSummary(true);
    panel.querySelector('.lt-summary-back').onclick = () => showSummary(false);
    panel.querySelector('.lt-summary-copy').onclick = async (e) => {
      if (!session?.summary) return;
      const b = e.currentTarget;
      try { await navigator.clipboard.writeText(session.summary); b.textContent = '복사됨'; } catch { b.textContent = '복사 실패'; }
      setTimeout(() => (b.textContent = '복사'), 1500);
    };
    panel.querySelector('.lt-export').onclick = () => {
      if (!session?.rows.length) return;
      const T = globalThis.Transcript;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([T.toMarkdown(session)], { type: 'text/markdown' }));
      a.download = T.fileName(session, 'md');
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
  }
  function filterRow(el) {
    const term = panelSearch()?.value.trim().toLowerCase();
    const row = rowOf(el);
    el.hidden = (bmOnly && !row?.bm) || (!!term && !`${row?.ko || ''} ${row?.en || ''}`.toLowerCase().includes(term));
  }
  function applyFilter() {
    if (!panelList) return;
    for (const el of panelList.children) filterRow(el);
    const visible = [...panelList.children].some((el) => !el.hidden);
    const none = panelList.children.length > 0 && !visible;
    const msg = panel.querySelector('.lt-panel-nomatch');
    const term = panelSearch().value.trim();
    msg.textContent = !none ? '' : term ? `'${term}' 와 맞는 문장이 없습니다` : '북마크한 문장이 없습니다. 문장에 마우스를 올리고 북마크 버튼을 누르세요.';
    if (!filtering()) { forceScroll = true; syncPanel(); }
  }
  function paintCount() {
    const el = panel?.querySelector('.lt-count');
    if (!el) return;
    const n = session?.rows.length || 0, b = session?.rows.filter((r) => r.bm).length || 0;
    el.textContent = n ? `${n}문장${b ? ` · 북마크 ${b}` : ''}` : '';
    panel.querySelector('.lt-summarize').disabled = n < 5;
    panel.querySelector('.lt-export').disabled = !n;
  }
  function paintRowExtras(el, row) {
    el.classList.toggle('lt-bm', !!row.bm);
    el.querySelector('.lt-act-bm').setAttribute('aria-pressed', String(!!row.bm));
    const ex = el.querySelector('.lt-explain');
    if (row.explain && !row.explainHidden) { ex.hidden = false; ex.textContent = row.explain; }
  }
  function toggleBookmark(el) {
    const row = rowOf(el);
    if (!row) return;
    row.bm = !row.bm;
    paintRowExtras(el, row);
    filterRow(el);
    paintCount();
    saveSession();
  }
  // 「쉽게 다시 설명」과 요약 노트는 번역과 같은 모델을 쓴다. 자막 파일 모드면 이미 만든 번역기를, 아니면 설정을 받아 새로 만든다
  let helper = null;
  async function helperTranslator() {
    if (cap?.translator) return cap.translator;
    if (helper) return helper;
    const st = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (!st?.llmModel) throw new Error('설정에서 번역 모델을 먼저 정하세요');
    helper = new globalThis.Translator({ provider: st.llmProvider, baseUrl: st.llmBaseUrl, apiKey: st.llmKey, model: st.llmModel, topic: st.topic, termStyle: st.termStyle, sourceLang: st.sourceLang, targetLang: st.targetLang });
    return helper;
  }
  // 설정을 바꾸면 다음 설명과 요약부터 새 설정을 쓴다
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && ['llmProvider', 'llmBaseUrl', 'llmKey', 'llmModel', 'topic', 'termStyle', 'sourceLang', 'targetLang'].some((k) => c[k])) helper = null;
  });
  async function explainRow(el) {
    const row = rowOf(el);
    if (!row) return;
    const ex = el.querySelector('.lt-explain');
    if (row.explain) { row.explainHidden = !row.explainHidden; ex.hidden = row.explainHidden; ex.textContent = row.explain; return; }
    if (row.explaining) return;
    row.explaining = true;
    ex.hidden = false; ex.classList.add('lt-loading'); ex.textContent = '설명을 만드는 중…';
    try {
      const rows = session.rows, i = rows.indexOf(row);
      const ctx = rows.slice(Math.max(0, i - 2), i).concat(rows.slice(i + 1, i + 2));
      row.explain = await (await helperTranslator()).explain(row.en, row.ko, ctx);
      row.explainHidden = false;
      ex.textContent = row.explain;
      saveSession();
    } catch (e) {
      ex.textContent = `설명을 만들지 못했습니다. ${e.message || e}`;
    } finally {
      row.explaining = false;
      ex.classList.remove('lt-loading');
    }
  }
  function showSummary(open) {
    const view = panel?.querySelector('.lt-summary');
    if (!view) return;
    view.hidden = !open;
    panel.classList.toggle('lt-summary-open', open);
  }
  // 요약 노트의 Markdown 을 화면용으로 그린다. 제목(##)과 글머리(-)만 구분하고 나머지는 문단으로 둔다
  function paintSummary(text, loading = false) {
    const body = panel.querySelector('.lt-summary-body');
    body.classList.toggle('lt-loading', loading);
    body.replaceChildren(...text.split('\n').filter((l) => l.trim()).map((l) => {
      const d = document.createElement('div');
      const h = l.match(/^#{1,4}\s+(.*)/), li = l.match(/^\s*[-*]\s+(.*)/);
      d.className = h ? 'lt-sum-h' : li ? 'lt-sum-li' : 'lt-sum-p';
      d.textContent = (h?.[1] ?? li?.[1] ?? l).replace(/\*\*/g, '');
      return d;
    }));
    panel.querySelector('.lt-summary-copy').disabled = loading;
    panel.querySelector('.lt-summary-redo').disabled = loading;
  }
  let summarizing = false;
  async function openSummary(regenerate) {
    if (!session?.rows.length) return;
    showSummary(true);
    if (session.summary && !regenerate) { paintSummary(session.summary); return; }
    if (summarizing) return;
    summarizing = true;
    paintSummary('요약 노트를 만드는 중입니다. 강의 길이에 따라 10~30초 걸립니다.', true);
    const target = session;
    try {
      target.summary = await (await helperTranslator()).summarize(target.rows.filter((r) => r.en), target.title);
      saveSession(target);
      if (target === session) paintSummary(target.summary);
    } catch (e) {
      if (target === session) paintSummary(`요약 노트를 만들지 못했습니다. ${e.message || e}`);
    } finally { summarizing = false; }
  }
  function clearPanel() {
    panelRows.clear();
    currentEl = null;
    if (panelList) panelList.textContent = '';
    panel?.classList.remove('lt-has-rows', 'lt-no-video');
    if (panel) { showSummary(false); paintCount(); applyFilter(); }
  }
  // 행을 추가하거나 번역을 채운다. 영상 시각(vt0) 순서로 끼워 넣는다
  function upsertPanelRow(row) {
    ensurePanel();
    let el = panelRows.get(row.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'lt-row';
      el.dataset.vt0 = row.vt0 ?? '';
      const seekable = row.vt0 != null;
      el.tabIndex = seekable ? 0 : -1;
      if (seekable) el.setAttribute('role', 'button');
      el.classList.toggle('lt-noseek', !seekable);
      el.dataset.id = row.id;
      el.innerHTML = `<span class="lt-time"></span><div class="lt-text"><div class="lt-ko"></div><div class="lt-en"></div><div class="lt-explain" hidden></div></div>
        <div class="lt-row-actions"><button type="button" class="lt-act-bm" aria-pressed="false" aria-label="북마크" title="북마크">${ICONS.bookmark}</button><button type="button" class="lt-act-explain" aria-label="쉽게 다시 설명" title="쉽게 다시 설명">${ICONS.spark}</button></div>`;
      el.querySelector('.lt-time').textContent = clock(seekable ? row.vt0 * 1000 : row.t0);
      el.querySelector('.lt-en').textContent = row.en;
      el.querySelector('.lt-ko').lang = langs.target;
      const after = !seekable ? null
        : [...panelList.children].find((c) => c.dataset.vt0 !== '' && Number(c.dataset.vt0) > row.vt0);
      panelList.insertBefore(el, after || null);
      panelRows.set(row.id, el);
      panel.classList.add('lt-has-rows');
      panel.classList.toggle('lt-no-video', !seekable);
    }
    el.querySelector('.lt-ko').textContent = row.ko || (row.failed ? '번역 실패' : '번역 중…');
    el.classList.toggle('lt-wait', !row.ko && !row.failed);
    el.classList.toggle('lt-failed', !row.ko && !!row.failed);
    paintRowExtras(el, row);
    filterRow(el);
    paintCount();
    syncPanel();
  }
  function clock(ms) {
    const s = Math.floor(Math.max(0, ms) / 1000), h = Math.floor(s / 3600);
    const p = (n) => String(n).padStart(2, '0');
    return (h ? `${h}:` : '') + `${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  }
  // 재생 위치에 해당하는 줄 = 시작 시각이 현재 시각 이하인 마지막 줄. 영상이 없으면 마지막 줄
  function syncPanel() {
    if (!panelOpen || !panelList?.lastElementChild) return;
    const v = findVideo();
    let cur = panelList.lastElementChild;
    if (v) {
      const ct = v.currentTime + 0.3;
      cur = null;
      for (const el of panelList.children) {
        if (el.dataset.vt0 === '') continue;
        if (Number(el.dataset.vt0) <= ct) cur = el; else break;
      }
    }
    const changed = cur !== currentEl;
    if (changed) {
      currentEl?.classList.remove('lt-current');
      currentEl?.removeAttribute('aria-current');
      cur?.classList.add('lt-current');
      cur?.setAttribute('aria-current', 'true');
      currentEl = cur;
    }
    // timeupdate 마다 스크롤하면 사용자가 보던 위치를 계속 되돌리므로, 현재 줄이 바뀔 때만 따라간다.
    // 사용자가 목록을 직접 스크롤했다면 5초 동안은 따라가지 않음
    if (!cur || !(changed || forceScroll) || Date.now() - userScrollAt < 5000 || filtering()) return;
    forceScroll = false;
    const top = cur.offsetTop - panelList.clientHeight / 2 + cur.offsetHeight / 2;
    panelList.scrollTo({ top, behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  }
  function applyMode() {
    if (!box) return;
    box.classList.toggle('lt-show-en', showEnglish);
    // 값이 없으면 content.css 의 기본값을 쓴다
    const set = (name, v, unit = '') => (v ? box.style.setProperty(name, v + unit) : box.style.removeProperty(name));
    set('--lt-font', look.subFont, 'px');
    set('--lt-width', look.subWidth, 'px');
    set('--lt-lines', look.subLines);
    paintTools();
    trimLines();
    renderLive();
  }

  // ── 자막 박스의 표시 설정 메뉴. 값은 storage 에 저장하고, 위 onChanged 가 받아 바로 적용한다
  // [키, 이름, 한 번에 바꾸는 양, 최소, 최대, 기본값(content.css 와 같게), 단위]
  const LOOK_STEPS = [
    ['subFont', '글자', 2, 14, 40, 22, 'px'],
    ['subWidth', '너비', 80, 480, 1600, 960, 'px'],
    ['subLines', '줄 수', 1, 1, 6, 3, '줄'],
  ];
  function setupTools() {
    const gear = box.querySelector('.lt-gear'), menu = box.querySelector('.lt-menu');
    const setOpen = (open) => {
      menu.hidden = !open;
      gear.setAttribute('aria-expanded', String(open));
      box.classList.toggle('lt-menu-open', open);
    };
    gear.onclick = () => setOpen(menu.hidden);
    onKey(box, (e) => { if (e.key === 'Escape' && !menu.hidden) { setOpen(false); gear.focus(); } });
    document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !box.contains(e.target)) setOpen(false); }, true);
    const save = (o) => { try { chrome.storage.local.set(o).catch(() => {}); } catch {} };
    const step = (k, d) => {
      const [, , by, min, max, def] = LOOK_STEPS.find(([key]) => key === k);
      look[k] = Math.min(max, Math.max(min, (look[k] || def) + by * d));
      applyMode();
      save({ [k]: look[k] });
    };
    box.querySelector('.lt-en-toggle').onclick = () => { showEnglish = !showEnglish; applyMode(); save({ showEnglish }); };
    box.querySelectorAll('[data-font]').forEach((b) => (b.onclick = () => step('subFont', Number(b.dataset.font))));
    box.querySelector('.lt-panel-toggle').onclick = () => { const open = !panel?.classList.contains('lt-open'); ensurePanel(); setPanelOpen(open); };
    box.querySelector('.lt-hide').onclick = () => { hidden = true; box.style.display = 'none'; };
    menu.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-d]');
      if (b) step(b.parentElement.dataset.k, Number(b.dataset.d));
    });
    menu.querySelector('.lt-reset').onclick = () => {
      for (const k of ['subFont', 'subWidth', 'subLines']) delete look[k];
      try { chrome.storage.local.remove(['subFont', 'subWidth', 'subLines', 'overlayPos']).catch(() => {}); } catch {}
      resetOverlayPos();
      applyMode();
    };
  }
  function paintTools() {
    if (!box) return;
    const en = box.querySelector('.lt-en-toggle');
    en.setAttribute('aria-pressed', String(showEnglish));
    // 원문 버튼 이름은 실제 원문 언어(YouTube 트랙, 음성 인식이 알아낸 언어, 자막 글자)를 따른다. 모르면 「원문」
    const name = globalThis.Langs?.get(srcShown)?.label;
    en.textContent = srcShown ? srcShown.slice(0, 2).toUpperCase() : '원문';
    en.title = `원문${srcShown && name ? `(${name})` : ''} 같이 보기`;
    en.setAttribute('aria-label', en.title);
    for (const [k, , , min, max, def, unit] of LOOK_STEPS) {
      const v = look[k] || def;
      if (k === 'subFont') {
        box.querySelector('.lt-fontsize').textContent = v + 'px';
        box.querySelector('[data-font="-1"]').disabled = v <= min;
        box.querySelector('[data-font="1"]').disabled = v >= max;
        continue;
      }
      const row = box.querySelector(`.lt-menu [data-k="${k}"]`);
      row.querySelector('output').textContent = v + unit;
      row.querySelector('[data-d="-1"]').disabled = v <= min;
      row.querySelector('[data-d="1"]').disabled = v >= max;
    }
  }
  const ICONS = (() => {
    const i = (d) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    return {
      grip: '<svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="3" r="1.5"/><circle cx="7.5" cy="3" r="1.5"/><circle cx="2.5" cy="8" r="1.5"/><circle cx="7.5" cy="8" r="1.5"/><circle cx="2.5" cy="13" r="1.5"/><circle cx="7.5" cy="13" r="1.5"/></svg>',
      minus: i('<path d="M5 12h14"/>'),
      plus: i('<path d="M12 5v14M5 12h14"/>'),
      more: i('<circle cx="5" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="19" cy="12" r="1.2" fill="currentColor"/>'),
      eyeOff: i('<path d="M3 3l18 18"/><path d="M10.6 5.1A10.5 10.5 0 0 1 12 5c6 0 9.5 7 9.5 7a17 17 0 0 1-3.2 4.2M6.6 6.6C3.9 8.4 2.5 12 2.5 12s3.5 7 9.5 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'),
      bookmark: i('<path d="M6 4h12v17l-6-4-6 4z"/>'),
      spark: i('<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>'),
      search: i('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
      close: i('<path d="M6 6l12 12M18 6 6 18"/>'),
      back: i('<path d="M15 6l-6 6 6 6"/>'),
    };
  })();

  // 자막 줄이나 손잡이를 끌어 옮긴다. 위치는 기억하고, 손잡이를 두 번 누르면 원래 자리로 돌아간다
  function makeDraggable(el) {
    let sx, sy, ox, oy, drag = false;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, .lt-menu')) return; // 버튼을 누를 때 끌기가 시작되면 클릭이 버튼에 가지 않는다
      drag = true; sx = e.clientX; sy = e.clientY;
      const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag) return;
      placeOverlay(ox + e.clientX - sx, oy + e.clientY - sy);
    });
    const end = () => {
      if (!drag) return;
      drag = false;
      const r = el.getBoundingClientRect();
      try { chrome.storage.local.set({ overlayPos: { left: Math.round(r.left), top: Math.round(r.top) } }).catch(() => {}); } catch {}
    };
    el.addEventListener('pointerup', end);
    // 터치에서 끌기가 취소되거나 포인터 캡처를 잃으면 pointerup 이 오지 않는다
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
    el.querySelector('.lt-grip').addEventListener('dblclick', () => {
      resetOverlayPos();
      try { chrome.storage.local.remove('overlayPos').catch(() => {}); } catch {}
    });
  }
  function placeOverlay(left, top) {
    const r = box.getBoundingClientRect();
    box.style.left = Math.min(Math.max(0, left), Math.max(0, innerWidth - r.width)) + 'px';
    box.style.top = Math.min(Math.max(0, top), Math.max(0, innerHeight - r.height)) + 'px';
    box.style.bottom = 'auto'; box.style.transform = 'none';
  }
  function resetOverlayPos() {
    if (!box) return;
    for (const p of ['left', 'top', 'bottom', 'transform']) box.style.removeProperty(p);
  }
  function restoreOverlayPos() {
    try {
      chrome.storage.local.get('overlayPos').then(({ overlayPos: p }) => { if (p && box) placeOverlay(p.left, p.top); }).catch(() => {});
    } catch {}
  }

  // 번역이 끝난 문장을 맨 아래에 붙이고, 기존 줄은 새 줄 높이만큼 위로 밀려 올라가게 한다.
  // 글자 크기는 모든 줄이 같고, 이전 줄은 흐리게만 처리한다(content.css).
  function appendLine(id, ko, en) {
    ensureOverlay();
    if (shown.has(id)) return;
    shown.add(id);
    const line = document.createElement('div');
    line.className = 'lt-line';
    const koEl = document.createElement('div');
    koEl.className = 'lt-ko';
    koEl.lang = langs.target;
    koEl.textContent = ko;
    const enEl = document.createElement('div');
    enEl.className = 'lt-en';
    enEl.textContent = en;
    const chip = document.createElement('span');
    chip.className = 'lt-chip';
    chip.append(koEl, enEl);
    line.append(chip);
    trackEl.append(line);
    // 화면 낭독기에는 새로 확정된 자막 한 줄만 알린다(지난 줄을 다시 읽지 않게 통째로 바꾼다)
    const sr = box.querySelector('.lt-sr');
    if (sr && !hidden) sr.textContent = ko;
    // 트랙은 아래쪽에 붙어 있어서 위쪽 줄을 지워도 보이는 줄은 움직이지 않는다.
    // 높이로 잘라 내면 넘친 줄의 아랫부분이 띠처럼 남아서, 보일 줄 수만 남기고 지운다
    trimLines();
    if (reduceMotion.matches) return;
    const h = line.offsetHeight;
    trackEl.animate([{ transform: `translateY(${h}px)` }, { transform: 'none' }],
      { duration: 280, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    line.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, easing: 'ease-out' });
  }

  function trimLines() {
    const keep = look.subLines || LOOK_STEPS.find(([k]) => k === 'subLines')[5];
    while (trackEl && trackEl.children.length > keep) trackEl.firstElementChild.remove();
  }
  // 아래 한 줄: 영어 보기면 인식 중인 영어, 아니면 듣고 있다는 표시만. 높이가 고정이라 박스가 출렁이지 않음
  function renderLive() {
    if (!liveEl) return;
    // 영어는 한 줄에 들어가게 끝부분만 보여 줌
    const en = pending?.en.length > 110 ? '…' + pending.en.slice(-110) : pending?.en;
    // 자막 파일 모드에서는 번역이 아직 없는 문장을 영어로라도 보여 준다
    const text = pending ? (showEnglish || cap ? en : '') : '';
    const span = document.createElement('span');
    if (text) span.textContent = text;
    else if (listening && !cap) { span.className = 'lt-listening'; span.textContent = pending ? '알아듣는 중' : '듣는 중'; }
    liveEl.replaceChildren(...(span.textContent ? [span] : []));
  }

  // ── 강의 기록: 확정 문장과 번역을 세션 단위로 chrome.storage.local 에 누적
  // 같은 탭에서 다른 영상으로 넘어가면(YouTube 다음 영상, 강의 사이트의 다음 차시) 세션을 새로 연다.
  // 영상 위치 매개변수(t)와 해시는 같은 영상으로 본다
  // 주소가 그대로인 채 영상만 바뀌는 플레이어도 있어서, 그 주소에서 본 본편 영상의 길이(초)를 같이 쓴다.
  // 60초 미만은 광고나 미리보기로 보고 무시한다. 길이는 본 주소에서만 쓴다(주소가 바뀐 직후의 이전 길이를 섞지 않게)
  let mediaSeen = null; // { url, dur }
  function pageKey() {
    try { const u = new URL(location.href); u.hash = ''; u.searchParams.delete('t'); return u.href; }
    catch { return location.href; }
  }
  function noteMedia(v) {
    // YouTube 광고는 같은 <video> 에서 재생된다. 광고 길이를 본편 길이로 기록하면 기록이 광고 앞뒤로 갈라진다
    if (document.querySelector('#movie_player.ad-showing, .html5-video-player.ad-showing')) return;
    const d = v?.duration;
    if (Number.isFinite(d) && d >= 60) mediaSeen = { url: pageKey(), dur: Math.round(d) };
  }
  document.addEventListener('loadedmetadata', (e) => {
    if (e.target instanceof HTMLVideoElement && (e.target === video || videoArea(e.target) > 0)) noteMedia(e.target);
  }, true);
  function mediaKey() {
    noteMedia(video);
    const url = pageKey();
    return mediaSeen?.url === url ? `${url}|${mediaSeen.dur}` : url;
  }
  // 영상 길이를 아직 모르던 때 만든 키는 주소만 같으면 같은 영상으로 본다
  function sameMedia(a, b) {
    if (a === b) return true;
    const split = (k) => { const i = k.lastIndexOf('|'); return i < 0 || !/^\d+$/.test(k.slice(i + 1)) ? [k, ''] : [k.slice(0, i), k.slice(i + 1)]; };
    const [ua, da] = split(a), [ub, db] = split(b);
    // 스트리밍 플레이어는 끝날 무렵 길이를 1초 안쪽으로 고친다. 2초 또는 1% 차이까지는 같은 영상으로 본다
    return ua === ub && (!da || !db || Math.abs(da - db) <= Math.max(2, Math.max(da, db) * 0.01));
  }
  // 음성 인식 중 영상이 바뀌면 다음 문장을 기다리지 않고 바로 기록을 나눈다
  function splitSession(offsetMs = 0) {
    session.endedAt = Date.now();
    saveSession();
    newSession(session.topic, offsetMs, session.run);
    if (trackEl) trackEl.textContent = '';
    shown.clear(); pending = null; renderLive();
  }
  function newSession(topic, offsetMs = 0, run = null) {
    if (session) recentSessions = [session, ...recentSessions].slice(0, 4);
    session = {
      id: Date.now() - offsetMs, startedAt: Date.now() - offsetMs, endedAt: null,
      url: location.href, title: document.title, topic: topic || '', mediaKey: mediaKey(), rows: [],
      ...(run ? { run } : {}),
    };
    // 되감아 다시 인식된 문장 id → 같은 문장의 행 id. 세션마다 따로 두고 저장하지 않는다
    Object.defineProperty(session, 'aliases', { value: new Map() });
    clearPanel();
  }
  // 되감아 다시 들은 문장인지: 영상 구간이 겹치고(앞뒤 1초 여유) 낱말이 충분히 겹치면 같은 문장으로 본다.
  // 짧은 쪽 기준 60% 와 긴 쪽 기준 50% 를 둘 다 넘어야 한다. 짧은 문장이 다음 긴 문장에 다 들어 있다고 같은 문장이 되지 않게.
  // 한중일 글자는 띄어쓰기가 없거나 적어서 두 글자씩 묶어 비교한다
  const CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
  function words(t) {
    const out = new Set(t.toLowerCase().match(/[\p{L}\p{N}']+/gu)?.filter((w) => !CJK_CHAR.test(w)) || []);
    const cjk = (t.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).join('');
    for (let i = 0; i < cjk.length - 1; i++) out.add(cjk.slice(i, i + 2));
    return out;
  }
  function sameSpeech(a, b) {
    const wa = words(a), wb = words(b);
    const n = Math.min(wa.size, wb.size), m = Math.max(wa.size, wb.size);
    if (n < 3) return a.trim().toLowerCase() === b.trim().toLowerCase();
    let same = 0;
    for (const w of wa) if (wb.has(w)) same++;
    return same / n >= 0.6 && same / m >= 0.5;
  }
  function findDuplicate(row) {
    if (row.vt0 == null) return null;
    return session.rows.find((r) => r.vt0 != null
      && r.vt0 < row.vt1 + 1 && row.vt0 < (r.vt1 ?? r.vt0) + 1 && sameSpeech(r.en, row.en));
  }
  // 닫은 세션에서 같은 실행의 문장을 찾아 번역을 채운다. 못 찾으면 버린다(다른 실행이나 자막 파일 기록의 같은 번호 행을 덮지 않게)
  function fillLate(msg) {
    for (const s of recentSessions) {
      if ((s.run || null) !== (msg.run || null)) continue;
      const id = s.aliases?.get(msg.id) ?? msg.id;
      const row = s.rows.find((r) => r.id === id);
      if (!row) continue;
      if (msg.ko) { row.ko = msg.ko; row.failed = false; } else if (msg.failed && !row.ko) row.failed = true;
      saveSession(s);
      return true;
    }
    return false;
  }
  function record(msg) {
    // 이전 실행(중지 뒤, 자막 파일 모드로 바꾼 뒤)의 늦은 메시지는 그 실행의 세션에만 채운다
    if (session && (msg.run || null) !== (session.run || null)) {
      if (msg.kind === 'translated') fillLate(msg);
      else if (!session.rows.length && !session.run && msg.run && msg.run === runId) session.run = msg.run; // 새로 고친 뒤 이어 받는 경우
      if ((msg.run || null) !== (session.run || null)) return;
    }
    // 세션 도중 페이지를 새로 고치면 기록이 없으므로 이어서 새 세션을 만든다
    if (!session) newSession('', msg.t1 || 0, msg.run);
    else if (msg.kind === 'final' && session.rows.length && !sameMedia(session.mediaKey, mediaKey())) splitSession(msg.t1 || 0);
    const id = session.aliases.get(msg.id) ?? msg.id;
    let row = session.rows.find((r) => r.id === id);
    // 번역만 오고 이 세션에 문장이 없으면, 영상이 바뀌기 전 세션의 문장이다
    if (!row && msg.kind === 'translated') { fillLate(msg); return; }
    if (!row) {
      row = { id: msg.id, en: msg.en, ko: '', t0: msg.t0 ?? 0, t1: msg.t1 ?? 0 };
      // 영상 시각(초). 메시지가 도착한 지금이 발화 끝(t1)이라 보고, 발화 길이만큼 거슬러 시작 시각을 잡는다
      const v = findVideo();
      if (v && Number.isFinite(v.currentTime)) {
        row.vt1 = v.currentTime;
        row.vt0 = Math.max(0, v.currentTime - ((row.t1 - row.t0) / 1000) * (v.playbackRate || 1));
      }
      const dup = findDuplicate(row);
      if (dup) { session.aliases.set(msg.id, dup.id); row = dup; }
      else session.rows.push(row);
    }
    if (msg.ko) { row.ko = msg.ko; row.failed = false; }
    else if (msg.failed && !row.ko) row.failed = true;
    upsertPanelRow(row);
    // 발화가 쉬지 않고 이어져도 10초마다는 저장되게
    clearTimeout(saveTimer);
    if (Date.now() - (session.savedAt || session.startedAt) > 10000) saveSession();
    else saveTimer = setTimeout(saveSession, 1500);
  }
  async function saveSession(target) {
    // 아래 await 사이에 새 세션이 시작돼 session 이 바뀌어도, 시작할 때의 세션을 그 키에 저장한다
    const s = target || session;
    if (s === session) clearTimeout(saveTimer);
    if (!s?.rows.length) return;
    const { KEY_PREFIX, MAX_SESSIONS } = globalThis.Transcript;
    const key = KEY_PREFIX + s.id;
    s.savedAt = Date.now();
    try {
      // 세션의 첫 저장 때만, 쓰기 전에 오래된 기록 정리 (저장 공간이 찬 상태에서도 새 기록이 들어가게)
      if (!s.pruned) {
        s.pruned = true;
        const old = sessionsToPrune(await chrome.storage.local.get(null), key, s.url, KEY_PREFIX, MAX_SESSIONS);
        if (old.length) await chrome.storage.local.remove(old);
      }
      await chrome.storage.local.set({ [key]: s });
    } catch (e) { console.warn('강의 기록 저장 실패:', e); }
  }
  addEventListener('pagehide', () => saveSession());
  // 지울 기록을 고른다. 모두 합쳐 max 개까지 두고, 넘치면 지금 사이트(출처)의 오래된 기록부터 지운다.
  // 지금 사이트에 지울 기록이 없을 때만 다른 사이트의 가장 오래된 기록을 지운다.
  // 한 페이지가 자막 파일을 바꿔 끼우며 새 기록을 계속 만들어도 다른 사이트의 기록은 밀려나지 않는다(자막은 다른 사이트로 넘어가면 멈춘다)
  function sessionsToPrune(all, key, url, prefix, max) {
    const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };
    const mine = originOf(url);
    const oldest = (a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length));
    const keys = Object.keys(all).filter((k) => k.startsWith(prefix) && k !== key).sort(oldest);
    const over = keys.length - (max - 1);
    if (over <= 0) return [];
    const own = keys.filter((k) => originOf(all[k]?.url) === mine);
    const others = keys.filter((k) => originOf(all[k]?.url) !== mine);
    return [...own, ...others].slice(0, over);
  }

  function onCaption(msg) {
    if (msg.kind === 'final' || msg.kind === 'translated') record(msg);
    // 화면에는 지금 실행의 자막만 띄운다. 중지한 뒤 늦게 온 번역이 자막 박스를 다시 만들던 문제를 막는다
    if (!listening || (msg.run && runId && msg.run !== runId)) return;
    if (msg.kind === 'final') setSrcShown(msg.lang || (langs.source !== 'auto' ? langs.source : srcShown));
    ensureOverlay();
    if (msg.kind === 'interim') pending = { id: null, en: msg.en };
    else if (msg.kind === 'final') pending = { id: msg.id, en: msg.en };
    else if (msg.kind === 'translated') {
      if (msg.ko) appendLine(msg.id, msg.ko, msg.en);
      if (pending?.id === msg.id) pending = null;
    }
    renderLive();
  }

  function onStatus(msg) {
    // 지난 실행의 상태 메시지(중지 뒤에 도착한 오류 등)는 무시한다
    if (msg.run && runId && msg.run !== runId && msg.status !== 'connecting' && !msg.resume) return;
    if (msg.status === 'connecting' || msg.resume) {
      runId = msg.run || null;
      setLangs(msg);
      setSrcShown(langs.source !== 'auto' ? langs.source : null);
      saveSession();
      if (!session || (session.run || null) !== runId) newSession(msg.topic, 0, runId);
    }
    if (msg.status === 'connecting' || msg.status === 'listening') listening = true;
    // 실행 중이 아닐 때 온 오류나 중지는 띄울 자막 박스가 없으면 넘긴다
    if (!listening && !box && msg.status !== 'connecting') return;
    if (msg.status === 'stopped') { listening = false; if (runId) runId = 'ended:' + runId; } // 지난 실행의 메시지는 이후 모두 걸러진다
    if (msg.status === 'error' && msg.fatal) {
      listening = false; pending = null;
      // 페이지 안에서 돌던 폴백 캡처면 여기서 끄고 background 에 알린다
      if (fallbackPipeline) { fallbackPipeline.stop(); fallbackPipeline = null; try { chrome.runtime.sendMessage({ type: 'FALLBACK_DEAD' }).catch(() => {}); } catch {} }
    }
    if (msg.status === 'stopped' && session) { session.endedAt = Date.now(); saveSession(); }
    ensureOverlay();
    if (msg.status === 'stopped') {
      // 오류 안내가 떠 있으면 읽을 시간을 두고 지운다
      const keep = statusEl?.classList.contains('lt-error');
      if (!keep) setStatus('중지됨');
      const old = box; box = null;
      setTimeout(() => old?.remove(), keep ? 10000 : 1500);
      return;
    }
    const hint = captionSkip?.text || (ytHint ? 'YouTube 자막(CC)을 켜면 음성 인식 대신 더 정확한 자막을 씁니다' : '');
    const text = { connecting: '연결 중…', listening: hint, error: msg.message || '알 수 없는 오류가 났습니다' }[msg.status] ?? '';
    if (msg.status === 'listening' && hint) setTimeout(() => { if (statusEl?.textContent === hint) statusEl.textContent = ''; }, 10000);
    setStatus(text, msg.status === 'error' ? 'error' : '');
    renderLive();
  }
  // 실행과 상관없는 안내(페이지를 새로 고쳐 자막이 끊김 등). 잠깐 보이고 사라진다
  function notice(text, kind = '') {
    if (cap || listening) { ensureOverlay(); setStatus(text, kind); return; }
    ensureOverlay();
    setStatus(text, kind);
    const mine = box;
    setTimeout(() => { if (box === mine && !cap && !listening) { box = null; mine.remove(); } }, 10000);
  }

  // ── 자막 파일 모드: 페이지가 받아 둔 자막 파일(VTT)을 문장으로 묶어 미리 번역하고, 재생 위치에 맞춰 보여 준다.
  // 음성 인식을 쓰지 않으므로 번역을 기다리는 지연이 없고, 시각도 자막 파일 그대로라 정확하다.
  let cap = null; // { id, url, mediaKey, key, style, settings, session, rows, cur, claimed, workers, translator, timer }
  const CHUNK = 12; // 한 번에 번역할 문장 수
  const WORKERS = 2; // 동시에 보낼 번역 요청 수
  const MAX_PRETRANS = 60; // 미리 번역한 강의를 이만큼까지 저장
  const isVtt = (u) => /\.vtt(\?|$)/i.test(u);
  const isTimedtext = (u) => /^https:\/\/(www\.)?youtube\.com\/api\/timedtext\?/.test(u);
  const onYouTube = () => /(^|\.)youtube\.com$/.test(location.hostname);
  const ytVideoId = () => new URLSearchParams(location.search).get('v');
  let switchTimer;
  let switching = false;
  let restartedFor = null; // 음성 인식에서 자막 파일 모드로 갈아타기를 시도한 영상(주소)
  let ytHint = false; // YouTube 에서 자막이 없어 음성 인식으로 시작했는지. CC 를 켜라고 안내한다
  let captionSkip = null; // 자막을 찾았지만 쓰지 않은 이유. { reason: 'lang', text } 는 YouTube 자막이 강의 언어와 다름. 음성 인식으로 시작하면 이 안내를 보여 준다
  // 페이지가 받은 자막 파일 주소와 처음 본 시각(받은 순서). performance 의 자원 목록은 기본 250개에서 차면 더 기록하지 않는다.
  // 영상 조각을 계속 받는 강의 사이트에서는 금방 차므로, 관찰자로 따로 모아 둔다(관찰자는 목록이 차도 알림을 받음)
  const seenVtt = []; // [{ url, at }]
  const seenUrls = () => seenVtt.map((e) => e.url);
  let navAt = 0; // 주소가 마지막으로 바뀐 시각. 그 뒤에 처음 받은 자막 파일은 이름이 달라도 이 차시의 것으로 본다
  let lastHref = location.href;
  function noteVtt(urls) {
    let added = false;
    for (const url of urls) if ((isVtt(url) || isTimedtext(url)) && !seenVtt.some((e) => e.url === url)) { seenVtt.push({ url, at: Date.now() }); added = true; }
    if (!added) return;
    if (cap) { clearTimeout(switchTimer); switchTimer = setTimeout(() => { switchTimer = null; switchCaptions(); }, 800); }
    // 영상을 틀기 전에 시작해 음성 인식으로 돌던 중에 자막 파일이 들어오면 자막 모드로 갈아탄다(사이트 무관).
    // 자막을 받지 못해 다시 음성 인식으로 돌아오는 경우 되풀이하지 않게 영상마다 한 번만 시도한다
    else if (listening && findSource(false) && restartedFor !== (ytVideoId() || pageKey())) {
      restartedFor = ytVideoId() || pageKey();
      try { chrome.runtime.sendMessage({ type: 'RESTART' }).catch(() => {}); } catch {}
    }
  }
  let observer = null;
  try {
    observer = new PerformanceObserver((list) => noteVtt(list.getEntries().map((e) => e.name)));
    observer.observe({ type: 'resource', buffered: true });
  } catch {}
  const lastSeg = () => location.pathname.split('/').filter(Boolean).pop() || '';
  const fileOf = (u) => u.split('?')[0].split('/').pop();

  // 영상의 <track> 자막. 플레이어가 자막 파일을 <track> 으로 붙이는 사이트(video.js 계열 등)에서 주소를 바로 얻는다
  function trackSource() {
    const v = findVideo();
    if (!v) return null;
    const tracks = [...v.querySelectorAll('track[src]')].filter((t) => !t.kind || /^(captions|subtitles)$/.test(t.kind) && isVtt(t.src));
    const want = langs.source === 'auto' ? null : langs.source;
    const t = tracks.find((x) => want && (x.srclang || '').split('-')[0] === want) || tracks[0];
    return t ? { kind: 'vtt', id: t.src, url: t.src } : null;
  }
  // 플레이어가 자막을 파일 없이 직접 넣는 경우(HLS 자막 등). 영상 길이의 절반 이상을 덮을 만큼 쌓였을 때만 쓴다
  function cueSource() {
    const v = findVideo();
    if (!v?.textTracks) return null;
    for (const tt of v.textTracks) {
      if (!/^(captions|subtitles)$/.test(tt.kind) || tt.mode === 'disabled' || !tt.cues || tt.cues.length < 3) continue;
      const cues = [...tt.cues].map((c) => ({ start: c.startTime, end: c.endTime, text: String(c.text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() })).filter((c) => c.text);
      const span = cues.at(-1)?.end - cues[0]?.start;
      if (cues.length >= 3 && (!Number.isFinite(v.duration) || span >= v.duration * 0.5)) return { kind: 'dom', id: `cues:${pageKey()}:${tt.language || tt.label || ''}`, cues };
    }
    return null;
  }

  // 자막 출처를 고른다. 1) 영상의 <track> 2) 주소 마지막 부분(introduction 등)이 파일 이름에 든 자막 파일
  // 3) 주소가 바뀐 뒤에 처음 받은 자막 파일 4) 페이지에 그려진 자막 목록 5) 플레이어가 넣어 둔 자막
  // 6) 가장 최근 자막 파일. allowStale=false 면 6) 을 쓰지 않는다. 차시를 옮긴 직후에는 6) 이 이전 차시 자막일 수 있어서다
  function findSource(allowStale = true) {
    // YouTube: CC 를 켜면 플레이어가 받는 timedtext 중 지금 영상(v)의 것. 영상 id 로 고르므로 이전 영상 자막이 섞이지 않는다
    if (onYouTube()) {
      const v = ytVideoId();
      // YouTube 자동 번역(tlang)이 켜져 있으면 플레이어는 번역본만 받는다. 주소에서 tlang 을 지워 원문 트랙으로 받는다
      const tracks = v ? seenUrls().filter((u) => isTimedtext(u) && new URL(u).searchParams.get('v') === v) : [];
      const q = (u) => new URL(u).searchParams;
      const want = langs.source === 'auto' ? (u) => q(u).get('kind') === 'asr' : (u) => (q(u).get('lang') || '').split('-')[0] === langs.source;
      const t = tracks.filter(want).pop() || tracks.pop();
      if (!t) return null;
      const lang = new URL(t).searchParams.get('lang') || '';
      // id 는 미리 번역 캐시 키가 된다. 자동 번역본을 원문으로 잘못 받던 때의 캐시를 버리려고 접두어를 바꿨다(yt → ytsrc).
      // 같은 언어의 사람 자막과 자동 자막이 같은 키를 쓰지 않게 kind 도 붙인다
      return { kind: 'yt', id: `ytsrc:${v}:${lang}${new URL(t).searchParams.get('kind') === 'asr' ? ':asr' : ''}`, url: t };
    }
    const track = trackSource();
    if (track) return track;
    const all = [...new Set([...seenUrls(), ...performance.getEntriesByType('resource').map((e) => e.name)].filter(isVtt))];
    const seg = lastSeg();
    const match = seg && all.filter((u) => fileOf(u).includes(seg)).pop();
    if (match) return { kind: 'vtt', id: match, url: match };
    const fresh = navAt && seenVtt.filter((e) => isVtt(e.url) && e.at > navAt + 300).pop();
    if (fresh) return { kind: 'vtt', id: fresh.url, url: fresh.url };
    const cues = domCues();
    if (cues) return { kind: 'dom', id: 'dom:' + pageKey(), cues }; // 저장 키라서 영상 길이를 섞지 않는다
    const tc = cueSource();
    if (tc) return tc;
    const latest = all.pop();
    return allowStale && latest ? { kind: 'vtt', id: latest, url: latest } : null;
  }
  // 페이지의 자막 목록: 문장 조각마다 <a class="line" href="<차시 경로>?t=6"> 처럼 차시 주소와 시각을 단 링크로 그리는 사이트가 있다.
  // 링크 경로가 지금 주소와 같을 때만 쓴다(차시를 옮긴 직후 이전 차시 패널이 남아 있을 수 있음)
  function domCues() {
    const here = location.pathname.replace(/\/+$/, '');
    const cues = [];
    for (const a of document.querySelectorAll('[data-transcript-content] a.line, .transcripts a.line')) {
      let u; try { u = new URL(a.getAttribute('href') || '', location.href); } catch { continue; }
      const t = Number(u.searchParams.get('t'));
      const text = a.textContent.replace(/\s+/g, ' ').trim();
      if (u.pathname.replace(/\/+$/, '') !== here || !Number.isFinite(t) || !text) continue;
      cues.push({ start: t, text });
    }
    cues.sort((x, y) => x.start - y.start).forEach((c, i) => { c.end = cues[i + 1]?.start ?? c.start + 5; });
    return cues.length >= 3 ? cues : null;
  }

  // 플레이어가 자막 파일을 받지 않았을 때(자막 CC 가 꺼져 있거나 아직 재생 전) 이웃 차시의 자막 주소로 이 차시의 주소를 짐작한다.
  // 자막 파일 이름이 「번호-차시이름.vtt」 규칙인 사이트에서, 같은 강의의 자막 주소(이번에 받은 것이나 지난 기록)와
  // 페이지의 차시 목록 순서를 맞춰 번호를 정한다. 주소마다 한 번만 시도한다
  const guessedFor = new Set();
  async function knownVtts() {
    const urls = seenUrls().filter(isVtt);
    if (cap?.url && isVtt(cap.url)) urls.push(cap.url);
    try {
      const parent = location.pathname.replace(/\/+$/, '').replace(/[^/]+$/, '');
      const all = await chrome.storage.local.get(null);
      for (const [k, v] of Object.entries(all)) {
        if (!k.startsWith(globalThis.Transcript.KEY_PREFIX) || !v?.captionsUrl || !isVtt(v.captionsUrl)) continue;
        let p = ''; try { p = new URL(v.url).pathname.replace(/\/+$/, '').replace(/[^/]+$/, ''); } catch {}
        // 같은 사이트의 기록만 본다. 경로만 비교하면 다른 사이트가 경로를 흉내 내 이 사람이 들은 강의를 알아낼 수 있다
        let o = ''; try { o = new URL(v.url).origin; } catch {}
        if (p === parent && o === location.origin) urls.push(v.captionsUrl);
      }
    } catch {}
    return [...new Set(urls)];
  }
  function siblingSlugs() {
    const parent = location.pathname.replace(/\/+$/, '').replace(/[^/]+$/, '');
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
      let u; try { u = new URL(a.getAttribute('href'), location.href); } catch { continue; }
      if (u.origin !== location.origin) continue;
      const p = u.pathname.replace(/\/+$/, '');
      if (p.replace(/[^/]+$/, '') !== parent) continue;
      const slug = p.split('/').pop();
      if (slug && !out.includes(slug)) out.push(slug);
    }
    return out;
  }
  async function guessSibling() {
    const key = pageKey(), seg = lastSeg();
    if (!seg || guessedFor.has(key)) return null;
    guessedFor.add(key);
    const known = (await knownVtts()).map((u) => ({ u, m: fileOf(u).match(/^(\d+)-(.+)\.vtt$/i) })).filter((x) => x.m);
    if (!known.length) return null;
    const order = siblingSlugs();
    const tries = [];
    for (const k of known.reverse()) {
      const dir = k.u.split('?')[0].replace(/[^/]+$/, ''), idx = Number(k.m[1]);
      const pk = order.indexOf(k.m[2]), pn = order.indexOf(seg);
      const est = pk >= 0 && pn >= 0 ? idx + (pn - pk) : null;
      for (const n of [est, est != null ? est - 1 : null, est != null ? est + 1 : null, idx + 1, idx - 1])
        if (n != null && n >= 0 && n !== idx) tries.push(`${dir}${n}-${seg}.vtt`);
    }
    for (const url of [...new Set(tries)].slice(0, 6)) {
      const r = await chrome.runtime.sendMessage({ type: 'FETCH_VTT', url }).catch(() => null);
      if (r?.text) return { kind: 'vtt', id: url, url, text: r.text };
    }
    return null;
  }

  // 차시가 바뀌면(주소 또는 새 자막 파일) 자막을 바꾼다. 새 차시의 자막을 못 찾으면 이전 차시 자막을 계속 보이지 않게 멈추고 기다린다
  async function switchCaptions() {
    if (!cap || switching) return;
    switching = true;
    try {
      const src = findSource(sameMedia(cap.mediaKey, mediaKey()));
      if (src && src.id === cap.id) return;
      if (src && await startCaptions(cap.settings, src)) return;
      if (!cap || sameMedia(cap.mediaKey, mediaKey())) return;
      const settings = cap.settings;
      const guess = await guessSibling();
      if (guess && await startCaptions(settings, guess)) return;
      if (!cap || sameMedia(cap.mediaKey, mediaKey())) return;
      stopCaptions();
      cap = null;
      ensureOverlay();
      if (trackEl) trackEl.textContent = '';
      shown.clear(); pending = null; renderLive();
      waitForCaptions(settings);
    } finally { switching = false; }
  }
  // 자막을 못 찾아 기다리는 동안의 안내. 오류가 아니라 저절로 이어지는 상태라 빨간색으로 띄우지 않는다
  let waitTimer = null;
  function waitForCaptions(settings) {
    pendingSettings = settings;
    setStatus('이 영상의 자막 파일을 기다리고 있어요. 영상을 재생하고, 플레이어의 자막(CC)이 꺼져 있으면 켜 주세요. 자막이 들어오면 바로 이어서 번역합니다.', 'wait');
    clearTimeout(waitTimer);
    waitTimer = setTimeout(() => {
      if (!pendingSettings || cap) return;
      setStatus('아직 이 영상의 자막 파일이 보이지 않아요. 자막이 없는 영상이면 확장 아이콘에서 자막을 껐다가 다시 시작하세요. 그러면 소리를 직접 받아써서 번역합니다.', 'wait');
    }, 30000);
  }
  let mismatchTicks = 0;
  let pendingSettings = null; // 자막을 못 찾아 멈춘 동안의 설정. 자막 파일이 들어오거나 패널이 열리면 다시 시작
  const ticker = setInterval(() => {
    // 확장을 다시 불러오면 이 스크립트는 끊긴 채 남는다. 새 스크립트와 다투지 않게 스스로 멈춘다
    if (!globalThis.__ltAlive?.() || !alive()) { teardown(); return; }
    if (location.href !== lastHref) { lastHref = location.href; navAt = Date.now(); }
    if (cap && !sameMedia(cap.mediaKey, mediaKey()) && !switchTimer && !switching) {
      switchTimer = setTimeout(() => { switchTimer = null; switchCaptions(); }, 1500);
    } else if (!cap && listening && session?.rows.length && session.source !== 'captions') {
      const key = mediaKey();
      // 3초 연속 다른 영상일 때만 나눈다(로딩 중 잠깐 바뀌는 값에 흔들리지 않게).
      // 세션 시작 기준 시각을 이어 가도록, 마지막 문장의 끝 시각만큼 앞당겨 새 세션을 연다
      if (!sameMedia(session.mediaKey, key)) { if (++mismatchTicks >= 3) { mismatchTicks = 0; splitSession(session.rows.at(-1)?.t1 || 0); } }
      else { mismatchTicks = 0; if (key.length > session.mediaKey.length) session.mediaKey = key; } // 길이를 알게 되면 키를 채운다
    } else if (!cap && pendingSettings && !switching) {
      const src = findSource(false);
      if (src) { const st = pendingSettings; pendingSettings = null; clearTimeout(waitTimer); startCaptions(st, src).then((ok) => { if (!ok && !cap) waitForCaptions(st); }); }
      else if (!guessedFor.has(pageKey())) {
        switching = true;
        guessSibling().then(async (g) => {
          if (g && pendingSettings && !cap) { const st = pendingSettings; pendingSettings = null; clearTimeout(waitTimer); if (!(await startCaptions(st, g)) && !cap) waitForCaptions(st); }
        }).finally(() => { switching = false; });
      }
    }
  }, 1000);
  function alive() { try { return !!chrome.runtime?.id; } catch { return false; } }
  function teardown() {
    clearInterval(ticker);
    observer?.disconnect();
    if (cap) { clearInterval(cap.timer); cap = null; }
    try { fallbackPipeline?.stop(); } catch {}
    fallbackPipeline = null;
  }

  async function startCaptions(settings, src) {
    let cues;
    if (src.kind === 'vtt') {
      let text = src.text;
      if (!text) {
        const r = await chrome.runtime.sendMessage({ type: 'FETCH_VTT', url: src.url });
        if (!r?.text) { console.warn('[LT] 자막 파일을 받지 못함:', r?.error); return false; }
        text = r.text;
      }
      cues = globalThis.Captions.parseVTT(text);
    } else if (src.kind === 'yt') {
      // 같은 출처라 페이지 쿠키가 실리는 콘텐츠 스크립트에서 먼저 받고, 안 되면 서비스 워커로 받는다
      let text = '';
      try { const u = new URL(src.url); u.searchParams.set('fmt', 'json3'); u.searchParams.delete('tlang'); const r = await fetch(u.href, { credentials: 'include' }); if (r.ok) text = await r.text(); } catch {}
      if (!text) { const r = await chrome.runtime.sendMessage({ type: 'FETCH_TIMEDTEXT', url: src.url }); text = r?.text || ''; if (!text) console.warn('[LT] YouTube 자막을 받지 못함:', r?.error); }
      cues = globalThis.Captions.parseJSON3(text);
      if (!cues.length) return false;
      // 받은 자막의 글자가 강의 언어와 다르면 쓰지 않는다(번역본을 원문으로 착각해 엉뚱하게 번역하는 것을 막음)
      // 고장이 아니라 언어 판정이 거른 것이라 오류 목록에 남기지 않는다. 이유는 CAPTIONS_TRY 응답으로 서비스 워커에 알리고, 서비스 워커가 사용자에게 보여 준다
      if (langs.source !== 'auto' && !matchesLanguage(cues, langs.source)) {
        captionSkip = { reason: 'lang', text: `이 영상의 YouTube 자막은 강의 언어(${globalThis.Langs.get(langs.source).label})가 아니라서 쓰지 않았습니다. 설정에서 강의 언어를 「자동 감지」로 바꾸면 이 자막을 씁니다.` };
        return false;
      }
    } else cues = src.cues;
    const sents = globalThis.Captions.toSentences(cues);
    if (sents.length < 3) return false;
    stopCaptions();
    pendingSettings = null;
    clearTimeout(waitTimer);
    saveSession();
    newSession(settings.topic);
    Object.assign(session, { source: 'captions', captionsUrl: src.url || location.href });
    session.rows = sents.map((x, i) => ({
      id: i + 1, en: x.en, ko: '', t0: Math.round(x.vt0 * 1000), t1: Math.round(x.vt1 * 1000), vt0: x.vt0, vt1: x.vt1,
    }));
    const key = 'pretrans:' + (src.kind === 'vtt' ? cacheUrl(src.url) : src.id);
    ytHint = false;
    setLangs(settings);
    // 용어 표기 방식, 지시문 버전, 언어가 바뀌면 저장해 둔 번역을 쓰지 않고 다시 번역한다
    const style = `${settings.termStyle || 'balanced'}:p${globalThis.Translator.PROMPT_VERSION}:${langs.source}>${langs.target}`;
    const cached = (await chrome.storage.local.get(key))[key];
    if (cached?.style === style && cached.ko?.length === session.rows.length) cached.ko.forEach((ko, i) => { if (ko) session.rows[i].ko = ko; });
    const glossary = settings.glossary || {};
    cap = {
      id: src.id, url: src.url, mediaKey: mediaKey(), key, style, settings, session, rows: session.rows, cur: -2, claimed: new Set(), workers: 0, errors: [],
      translator: new Translator({
        provider: settings.llmProvider, baseUrl: settings.llmBaseUrl, apiKey: settings.llmKey,
        model: settings.llmModel, glossary, topic: settings.topic, termStyle: settings.termStyle,
        sourceLang: langs.source, targetLang: langs.target,
      }),
    };
    ensureOverlay();
    setStatus('');
    if (trackEl) trackEl.textContent = '';
    shown.clear();
    for (const row of cap.rows) upsertPanelRow(row);
    hideNativeCaptions(true);
    setSrcShown(src.kind === 'yt' ? new URL(src.url).searchParams.get('lang') : langs.source !== 'auto' ? langs.source : detectScript(cues));
    cap.timer = setInterval(tickCaptions, 250);
    tickCaptions();
    pumpCaptions();
    showProgress();
    saveSession();
    prunePretrans(key);
    return true;
  }
  // 자동 감지일 때 자막 파일의 언어를 글자 모양으로 짐작한다. 라틴 문자는 어느 언어인지 알 수 없어 null
  function detectScript(cues) {
    for (const lang of ['ko', 'ja', 'zh']) if (matchesLanguage(cues, lang)) return lang;
    return null;
  }
  // 자막 글자가 강의 언어의 것인지 대략 본다. 영어 낱말은 글자가 많아 글자 수로 세면 영어 용어가 섞인 한국어 강의를 놓치므로,
  // 라틴 문자는 낱말 단위로, 한글·가나·한자는 글자 단위로 센다. 라틴 문자 언어끼리는 자주 쓰는 낱말로 가른다
  const STOP = {
    en: ['the', 'and', 'is', 'that', 'this', 'you', 'what', 'with', 'are', 'it', 'of', 'to'],
    es: ['el', 'la', 'que', 'de', 'los', 'las', 'es', 'una', 'por', 'para', 'con', 'y'],
    fr: ['le', 'la', 'les', 'est', 'une', 'que', 'des', 'et', 'pour', 'dans', 'pas', 'vous'],
    de: ['der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'mit', 'zu', 'wir', 'sie'],
    pt: ['o', 'a', 'que', 'de', 'os', 'não', 'uma', 'para', 'com', 'é', 'em', 'você'],
    vi: ['là', 'và', 'của', 'có', 'không', 'được', 'các', 'những', 'cho', 'này', 'một', 'với'],
  };
  function matchesLanguage(cues, lang) {
    const text = cues.slice(0, 60).map((c) => c.text).join(' ');
    const count = (re) => (text.match(re) || []).length;
    const hangul = count(/[가-힯]/g), kana = count(/[぀-ヿ]/g), han = count(/[一-鿿]/g);
    const latinWords = text.toLowerCase().match(/[a-zà-ỹ']+/g) || [];
    const units = hangul + kana + han + latinWords.length * 2 || 1;
    if (lang === 'ko') return hangul / units > 0.3;
    if (lang === 'ja') return (kana + han) / units > 0.3 && kana / Math.max(1, kana + han) > 0.1;
    if (lang === 'zh') return han / units > 0.3 && kana / Math.max(1, kana + han) < 0.05;
    if ((latinWords.length * 2) / units < 0.6) return false;
    if (!STOP[lang]) return true; // 목록에 없는 라틴 문자 언어는 글자 종류만 본다
    const score = (l) => latinWords.filter((w) => STOP[l].includes(w)).length;
    const mine = score(lang);
    return mine > 0 && Object.keys(STOP).every((l) => l === lang || score(l) <= mine);
  }
  // 자막을 받으려고 플레이어의 CC 를 켜면 원래 자막도 화면에 뜬다. 번역 자막과 겹치지 않게 숨긴다.
  // 그래서 사용자는 CC 를 켜 둔 채로 써도 된다(사이트가 CC 를 켜야 자막 파일을 받는 경우가 많다)
  function hideNativeCaptions(on) {
    let st = document.getElementById('lt-hide-yt-cc');
    if (on && !st) {
      st = document.createElement('style');
      st.id = 'lt-hide-yt-cc';
      st.textContent = [
        '#ytp-caption-window-container, .ytp-caption-window-container, .caption-window, .ytp-caption-segment, .captions-text',
        '.vjs-text-track-display, .plyr__captions, .jw-captions, .shaka-text-container',
      ].join(', ') + ' { display: none !important; visibility: hidden !important; }\nvideo::cue { color: transparent !important; background: transparent !important; text-shadow: none !important; }';
      document.head.append(st);
    } else if (!on) st?.remove();
  }
  function stopCaptions() {
    hideNativeCaptions(false);
    pendingSettings = null;
    clearTimeout(waitTimer);
    if (!cap) return;
    clearInterval(cap.timer);
    clearTimeout(switchTimer);
    switchTimer = null;
    cap = null;
    pending = null;
  }
  // 재생 위치의 문장 = 시작 시각이 현재 시각 이하인 마지막 문장
  function tickCaptions() {
    const v = cap && findVideo();
    if (!v) return;
    const ct = v.currentTime + 0.15, rows = cap.rows;
    let lo = 0, hi = rows.length - 1, idx = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (rows[m].vt0 <= ct) { idx = m; lo = m + 1; } else hi = m - 1; }
    if (idx === cap.cur) return;
    // 되감거나 건너뛰면 쌓인 줄을 비운다. 그대로 두면 지난 문장이 새 문장 위에 남는다
    if (idx < cap.cur || idx > cap.cur + 2) { if (trackEl) trackEl.textContent = ''; shown.clear(); }
    cap.cur = idx;
    showCaption();
    pumpCaptions();
  }
  function showCaption() {
    const row = cap.rows[cap.cur];
    if (row?.ko) { appendLine(row.id, row.ko, row.en); pending = null; }
    else pending = row ? { id: row.id, en: row.en } : null;
    renderLive();
  }
  // 재생 위치가 든 묶음부터 앞으로 차례로 번역하고, 끝까지 가면 앞쪽으로 돌아온다
  function nextChunk() {
    const n = Math.ceil(cap.rows.length / CHUNK);
    const start = Math.floor(Math.max(cap.cur, 0) / CHUNK);
    for (let k = 0; k < n; k++) {
      const c = (start + k) % n;
      if (!cap.claimed.has(c) && cap.rows.slice(c * CHUNK, (c + 1) * CHUNK).some((r) => !r.ko)) return c;
    }
    return null;
  }
  function pumpCaptions() {
    while (cap && cap.workers < WORKERS) {
      const c = nextChunk();
      if (c == null) return;
      const mine = cap;
      mine.claimed.add(c);
      mine.workers++;
      runChunk(mine, c).finally(() => { mine.workers--; if (cap === mine) { pumpCaptions(); showProgress(); } });
    }
  }
  async function runChunk(mine, c) {
    const rows = mine.rows.slice(c * CHUNK, (c + 1) * CHUNK).filter((r) => !r.ko);
    const before = mine.rows.slice(Math.max(0, c * CHUNK - 3), c * CHUNK);
    try {
      const ko = await mine.translator.translateBatch(rows.map((r) => r.en), before);
      rows.forEach((r, i) => { r.ko = ko[i]; r.failed = false; });
    } catch (e) {
      // 실패한 묶음은 다시 시도하지 않는다(키 오류면 같은 요청을 계속 보내게 됨). 자막을 다시 시작하면 재시도
      mine.errors.push(String(e.message || e));
      rows.forEach((r) => { r.failed = true; });
    }
    // 다른 실행이 같은 강의를 새로 시작했으면 이 묶음은 캐시에 쓰지 않는다(옛 상태로 덮지 않게)
    if (cap === mine || !cap || cap.key !== mine.key) {
      try { chrome.storage.local.set({ [mine.key]: { at: Date.now(), style: mine.style, ko: mine.rows.map((r) => r.ko || '') } }).catch(() => {}); } catch {}
    }
    saveSession(mine.session);
    if (cap !== mine) return;
    for (const r of rows) upsertPanelRow(r);
    if (rows.includes(cap.rows[cap.cur])) showCaption();
  }
  // 미리 번역 진행: 도는 표시 + 「번역 중 (40%)」. 끝나면 「번역 완료」를 잠깐 보여 주고 사라진다.
  // 실패한 묶음이 있으면 진행 중에는 개수를 같이 보이고, 남은 작업이 없으면 무엇이 왜 실패했는지 남긴다
  let doneTimer = null;
  function showProgress() {
    if (!statusEl || !cap) return;
    const total = cap.rows.length, done = cap.rows.filter((r) => r.ko).length, failed = cap.rows.filter((r) => !r.ko && r.failed).length;
    clearTimeout(doneTimer);
    const working = cap.workers > 0 || nextChunk() != null;
    if (!working && failed) {
      const why = explainError(cap.errors.at(-1) || '');
      setStatus(`${failed}문장을 번역하지 못했습니다. ${why} 자막을 다시 시작하면 그 문장만 다시 번역합니다.`, 'error');
      return;
    }
    if (done >= total) {
      if (!cap.announced) { cap.announced = true; setStatus('번역 완료', 'done'); doneTimer = setTimeout(() => setStatus(''), 2500); }
      return;
    }
    const pct = Math.floor((done / total) * 100);
    const el = (cls, text) => { const x = document.createElement('span'); x.className = cls; if (text) x.textContent = text; return x; };
    statusEl.className = 'lt-status lt-progress';
    statusEl.replaceChildren(el('lt-spin'), el('lt-ptext', `번역 중 (${pct}%)${failed ? ` · 실패 ${failed}문장` : ''}`));
  }
  // 번역 API 오류를 사용자가 알아들을 말로 바꾼다
  function explainError(m) {
    if (/LLM 401|LLM 403/.test(m)) return '번역 API 키가 맞지 않거나 권한이 없습니다. 설정을 확인하세요.';
    if (/LLM 404/.test(m)) return '번역 모델 이름이나 주소가 맞지 않습니다. 설정을 확인하세요.';
    if (/LLM 429/.test(m)) return '번역 요청이 한도를 넘었습니다. 잠시 뒤 다시 시도하세요.';
    if (/LLM 5\d\d/.test(m)) return '번역 서버에 일시적인 문제가 있습니다.';
    if (/허용되지 않은 번역 주소/.test(m)) return '설정의 번역 서버 주소를 확인하세요.';
    if (/Failed to fetch|NetworkError|응답 없음/.test(m)) return '번역 서버에 연결하지 못했습니다. 네트워크를 확인하세요.';
    return m ? `(${m.slice(0, 80)})` : '';
  }
  // 상태 알약의 글자와 종류(error, done, wait)를 한 곳에서 바꾼다. 진행 막대 상태는 여기서 지운다
  function setStatus(text, kind = '') {
    if (!statusEl) return;
    statusEl.className = 'lt-status' + (kind ? ` lt-${kind}` : '');
    statusEl.textContent = text;
  }
  // 미리 번역 캐시 키로 쓸 자막 주소. ?lang=ko 처럼 자막을 가르는 쿼리는 남기고,
  // CDN 서명이나 만료 시각처럼 받을 때마다 바뀌는 값은 지운다(같은 자막이 매번 새로 번역되지 않게)
  const VOLATILE = /^(x-amz-.*|expires?|exp|signature|sig|policy|key-pair-id|token|auth|hdnts|hmac|sv|se|sp|sr|st|spr|skoid|sktid|skt|ske|sks|skv|_)$/i;
  function cacheUrl(raw) {
    try {
      const u = new URL(raw);
      u.hash = '';
      for (const k of [...u.searchParams.keys()]) if (VOLATILE.test(k)) u.searchParams.delete(k);
      u.searchParams.sort();
      return u.search ? u.href : u.href.split('?')[0];
    } catch { return raw.split('?')[0]; }
  }
  async function prunePretrans(keep) {
    try {
      const all = await chrome.storage.local.get(null);
      const old = Object.keys(all).filter((k) => k.startsWith('pretrans:') && k !== keep)
        .sort((a, b) => (all[b].at || 0) - (all[a].at || 0)).slice(MAX_PRETRANS - 1);
      if (old.length) await chrome.storage.local.remove(old);
    } catch {}
  }

  // ── 폴백: tabCapture가 막힌 브라우저(Arc/Dia 등)에서 페이지 내에서 직접 탭 오디오 공유
  function startFallback(settings) {
    ensureOverlay();
    fallbackBtn?.remove();
    fallbackBtn = document.createElement('button');
    fallbackBtn.id = 'lt-fallback-btn';
    fallbackBtn.textContent = '이 탭의 오디오 공유하고 자막 시작';
    fallbackBtn.onclick = async () => {
      // 클릭 제스처가 살아 있을 때 AudioContext 를 만든다. 공유 다이얼로그를 거치면 제스처가 만료돼 suspended 로 시작함
      const audioContext = new AudioContext();
      try {
        // getDisplayMedia는 사용자 제스처가 필요해 버튼 클릭에서 호출. 다이얼로그에서 "이 탭" + "탭 오디오 공유" 선택.
        const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: { width: 1, height: 1, frameRate: 1 } });
        stream.getVideoTracks().forEach((t) => t.stop());
        if (!stream.getAudioTracks().length) throw new Error('탭 소리가 공유되지 않았습니다. 공유 창에서 「이 탭」을 고르고 「탭 오디오도 공유」를 켠 뒤 다시 누르세요.');
        fallbackPipeline = new Pipeline({ stream, settings, passthrough: false, audioContext, emit: (ev) => (ev.type === 'CAPTION' ? onCaption(ev) : onStatus(ev)) });
        stream.getAudioTracks()[0].onended = () => { stopFallback(); try { chrome.runtime.sendMessage({ type: 'FALLBACK_DEAD' }).catch(() => {}); } catch {} };
        fallbackBtn?.remove();
      } catch (e) {
        audioContext.close();
        const msg = e?.name === 'NotAllowedError' ? '탭 소리 공유를 취소했습니다. 버튼을 다시 누르고 공유 창에서 「이 탭」을 고르세요.' : e.message;
        onStatus({ status: 'error', message: msg });
      }
    };
    document.body.appendChild(fallbackBtn);
  }
  function stopFallback() {
    const p = fallbackPipeline;
    fallbackPipeline = null;
    fallbackBtn?.remove();
    // 마지막 문장의 번역까지 받은 뒤 중지를 알린다
    Promise.resolve(p?.stop()).catch(() => {}).finally(() => onStatus({ status: 'stopped' }));
  }

  // 페이지 안의 키 입력이 플레이어 단축키(YouTube 의 k, f, 스페이스 등)로 새지 않게, 자막 박스와 기록 패널 안에서 생긴 키 이벤트는 여기서 멈춘다.
  // 클릭도 막는다. 전체화면에서는 자막과 패널이 플레이어 안으로 옮겨져, 클릭이 플레이어의 재생·일시정지로 번지기 때문이다
  // 키는 검색창이나 버튼, 문장 줄처럼 직접 조작하는 요소에 포커스가 있을 때만 막는다. 박스 자체에 포커스가 있을 때까지 막으면 플레이어 단축키가 죽는다
  const CONTROL = 'input, textarea, button, [role="button"]';
  function isolateEvents(el) {
    // 웹 페이지가 만든 가짜 클릭과 키 입력(el.click(), dispatchEvent)은 받지 않는다. 요약이나 설명 버튼을 페이지가 대신 눌러 API 비용을 쓰게 할 수 있어서다
    for (const t of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'pointermove', 'keydown', 'keyup', 'keypress', 'input', 'change', 'submit']) {
      el.addEventListener(t, (e) => { if (!e.isTrusted) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
    }
    for (const t of ['keydown', 'keyup', 'keypress']) {
      el.addEventListener(t, (e) => { if (e.target !== box && e.target.closest?.(CONTROL)) e.stopPropagation(); });
    }
    for (const t of ['click', 'dblclick', 'mousedown', 'pointerdown', 'pointerup', 'mouseup', 'wheel', 'contextmenu']) {
      el.addEventListener(t, (e) => e.stopPropagation(), t === 'wheel' ? { passive: true } : undefined);
    }
    // 마우스로 누른 버튼이나 줄에 포커스가 남으면 다음 스페이스가 그 버튼을 또 누르고 플레이어에는 가지 않는다.
    // 마우스 클릭(detail>0)이 끝나면 포커스를 놓는다. 검색창은 그대로 둔다
    el.addEventListener('click', (e) => {
      if (!e.detail) return;
      setTimeout(() => { const a = document.activeElement; if (a && a !== document.body && el.contains(a) && !a.matches('input, textarea')) a.blur(); }, 0);
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PING') { sendResponse({ ok: true, running: !!(cap || listening || fallbackPipeline || pendingSettings) }); return; }
    if (msg.type === 'CAPTIONS_TRY') {
      setLangs(msg.settings);
      captionSkip = null;
      (async () => {
        const src = findSource() || await guessSibling();
        if (!src) { ytHint = onYouTube(); return false; }
        return startCaptions(msg.settings, src);
      })().then((ok) => sendResponse({ ok, skip: ok ? null : captionSkip }), (e) => { console.warn('[LT]', e); sendResponse({ ok: false }); });
      return true;
    }
    if (msg.type === 'CAPTIONS_STOP') stopCaptions();
    else if (msg.type === 'CAPTION') onCaption(msg);
    else if (msg.type === 'STATUS') onStatus(msg);
    else if (msg.type === 'NOTICE') notice(msg.text, msg.kind);
    else if (msg.type === 'FALLBACK_START') startFallback(msg.settings);
    else if (msg.type === 'FALLBACK_STOP') stopFallback();
    else if (msg.type === 'TOGGLE_OVERLAY') { hidden = !hidden; box && (box.style.display = hidden ? 'none' : ''); }
    else if (msg.type === 'TOGGLE_PANEL') { const wasOpen = !!panel?.classList.contains('lt-open'); ensurePanel(); setPanelOpen(!wasOpen); }
  });
})();
