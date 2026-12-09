// 페이지 전체 번역. 글 단락마다 번역을 원문 아래에 덧붙인다. 원문과 페이지의 다른 요소는 건드리지 않는다.
// 화면에 보이는 단락부터 번역하고, 스크롤해서 새로 보이는 단락을 이어서 번역한다. 끄면 덧붙인 것을 모두 지운다.
// 비용이 드는 기능이라 사용자가 팝업에서 켤 때만 시작하고, 페이지를 새로 고치거나 다른 주소로 가면 다시 켜지 않는다
(() => {
  if (globalThis.__ltPage === true) return;
  globalThis.__ltPage = true;

  // 번역 단위로 보는 요소. 안에 이런 요소를 또 가진 것은 건너뛰고 안쪽 것을 번역한다(같은 글을 두 번 보내지 않게)
  const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, dt, dd, blockquote, figcaption, td, th, summary, caption';
  // 이 안에 있는 단락은 번역하지 않는다. 코드, 입력칸, 메뉴, 확장 자신의 화면
  const SKIP = 'pre, script, style, noscript, textarea, select, button, svg, math, nav, [role="navigation"], [contenteditable=""], [contenteditable="true"], [aria-hidden="true"], [translate="no"], .notranslate, [id^="lt-"], lt-pt';
  const TAG = 'lt-pt';
  const BATCH = 12, BATCH_CHARS = 3000, MAX_CHARS = 6000;

  let on = false, job = 0, translator = null, io = null, mo = null, bar = null, startHref = '';
  let queue = new Set(), done = new WeakSet(), src = new WeakMap();
  const cache = new Map(); // 원문 → 번역. 껐다 켜도 같은 단락은 다시 요청하지 않는다
  let finished = 0, failed = 0, running = false, lastError = '';

  async function getTranslator() {
    if (translator) return translator;
    const st = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (!st?.llmModel) throw new Error('설정에서 번역 모델을 먼저 정하세요.');
    translator = new globalThis.Translator({ provider: st.llmProvider, baseUrl: st.llmBaseUrl, apiKey: st.llmKey, model: st.llmModel, glossary: st.glossary || {}, topic: st.topic, termStyle: st.termStyle, sourceLang: st.sourceLang, targetLang: st.targetLang });
    return translator;
  }
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && ['llmProvider', 'llmBaseUrl', 'llmKey', 'llmModel', 'topic', 'termStyle', 'sourceLang', 'targetLang'].some((k) => c[k])) translator = null;
  });

  // 단락의 원문. 덧붙인 번역과 스크립트는 빼고, 공백은 하나로 줄인다
  function textOf(el) {
    let s = '';
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest(`${TAG}, script, style, noscript`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) s += n.data;
    return s.replace(/\s+/g, ' ').trim();
  }
  // 번역할 만한 글인가. 영어 낱말이 있어야 하고, 이미 한글이 많은 단락은 건너뛴다
  function worth(text) {
    if (text.length < 2 || !/[A-Za-z]{2,}/.test(text)) return false;
    const hangul = (text.match(/[가-힣]/g) || []).length;
    return hangul / text.length < 0.3;
  }
  function candidates(root) {
    const list = [];
    if (root.nodeType !== 1) return list;
    const all = root.matches?.(BLOCKS) ? [root, ...root.querySelectorAll(BLOCKS)] : root.querySelectorAll(BLOCKS);
    for (const el of all) {
      if (done.has(el) || el.closest(SKIP) || el.querySelector(BLOCKS)) continue;
      list.push(el);
    }
    return list;
  }
  function watch(root) {
    for (const el of candidates(root)) io.observe(el);
  }

  // ── 번역 보내기. 한 번에 한 묶음만 보낸다(서비스 워커가 탭마다 1분 90번으로 제한한다)
  async function pump() {
    if (running) return;
    running = true;
    const my = job;
    try {
      while (on && my === job && queue.size) {
        const batch = [];
        let chars = 0;
        for (const el of queue) {
          queue.delete(el);
          if (!el.isConnected || done.has(el)) continue;
          const text = textOf(el);
          if (!worth(text)) continue;
          done.add(el);
          src.set(el, text);
          if (cache.has(text)) { attach(el, cache.get(text)); finished++; continue; }
          batch.push({ el, text: text.slice(0, MAX_CHARS) });
          chars += text.length;
          if (batch.length >= BATCH || chars >= BATCH_CHARS) break;
        }
        paint();
        if (!batch.length) continue;
        try {
          const tr = await getTranslator();
          const out = await tr.translateBatch(batch.map((b) => b.text), [], { page: true });
          if (!on || my !== job) return;
          batch.forEach((b, i) => { cache.set(src.get(b.el), out[i]); attach(b.el, out[i]); });
          finished += batch.length;
          lastError = '';
        } catch (e) {
          if (!on || my !== job) return;
          failed += batch.length;
          batch.forEach((b) => done.delete(b.el));
          lastError = readable(String(e.message || e));
          // 키나 모델이 틀린 오류는 다음 묶음도 똑같이 실패한다. 더 보내지 않는다
          if (/LLM 40[0134]|번역 모델을 먼저/.test(String(e.message || e))) { queue.clear(); break; }
        }
        paint();
      }
    } finally {
      running = false;
      paint();
    }
  }
  function readable(m) {
    if (/LLM 401|LLM 403/.test(m)) return '번역 API 키가 맞지 않거나 권한이 없습니다. 설정의 「연결 시험」을 눌러 보세요.';
    if (/LLM 404/.test(m)) return '번역 모델 이름이나 주소가 맞지 않습니다. 설정을 확인하세요.';
    if (/LLM 429/.test(m)) return '번역 요청 한도나 예산을 넘었습니다. 잠시 뒤 다시 켜 보세요.';
    if (/Extension context invalidated/.test(m)) return '확장을 다시 불러와서 이 탭과 연결이 끊겼습니다. 탭을 새로 고친 뒤 다시 켜 보세요.';
    return m.slice(0, 200);
  }
  function attach(el, ko) {
    el.querySelector(`:scope > ${TAG}`)?.remove();
    if (!ko) return;
    const t = document.createElement(TAG);
    t.setAttribute('lang', 'ko');
    t.setAttribute('translate', 'no');
    t.textContent = ko;
    el.appendChild(t);
  }

  // ── 페이지가 바뀔 때. 새로 생긴 단락은 지켜보고, 글이 바뀐 단락은 번역을 떼고 다시 번역한다
  let pendingNodes = new Set(), pendingTimer = 0;
  function onMutations(list) {
    // 한 페이지 앱이 다른 주소로 넘어가면 끈다. 켜 둔 페이지에서만 비용을 쓴다
    if (location.href !== startHref) { stop(); return; }
    for (const m of list) {
      const target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!target || target.closest(`${TAG}, [id^="lt-"]`)) continue;
      if (m.type === 'childList') {
        // 우리가 붙이거나 뗀 번역만 바뀐 것이면 넘어간다
        const ours = [...m.addedNodes, ...m.removedNodes].every((n) => n.nodeName === TAG.toUpperCase());
        if (ours) continue;
        for (const n of m.addedNodes) if (n.nodeType === 1) pendingNodes.add(n);
      }
      const block = target.closest(BLOCKS);
      if (block && done.has(block) && src.has(block)) pendingNodes.add(block);
    }
    if (pendingNodes.size && !pendingTimer) pendingTimer = setTimeout(flushMutations, 500);
  }
  function flushMutations() {
    pendingTimer = 0;
    if (!on) return;
    const nodes = pendingNodes;
    pendingNodes = new Set();
    for (const n of nodes) {
      if (!n.isConnected) continue;
      if (done.has(n) && src.has(n) && textOf(n) !== src.get(n)) {
        // 페이지가 단락의 글을 바꿨다. 낡은 번역을 떼고 다시 번역 대상에 넣는다
        n.querySelector(`:scope > ${TAG}`)?.remove();
        done.delete(n);
        io.unobserve(n);
        io.observe(n);
        continue;
      }
      watch(n);
    }
  }

  // ── 켜고 끄기
  function start() {
    if (on) return;
    on = true;
    job++;
    startHref = location.href;
    finished = 0; failed = 0; lastError = '';
    io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting && !done.has(e.target)) { queue.add(e.target); io.unobserve(e.target); }
      pump();
    }, { rootMargin: '600px 0px' });
    mo = new MutationObserver(onMutations);
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    showBar();
    watch(document.body);
    paint();
  }
  function stop() {
    if (!on) return;
    on = false;
    job++;
    io?.disconnect(); mo?.disconnect();
    io = null; mo = null;
    clearTimeout(pendingTimer); pendingTimer = 0; pendingNodes = new Set();
    queue = new Set(); done = new WeakSet(); src = new WeakMap();
    for (const t of document.querySelectorAll(TAG)) t.remove();
    bar?.remove();
    bar = null;
  }

  // ── 상태 막대. 왼쪽 아래에 두고, 「원문만 보기」로 끈다
  function showBar() {
    if (bar) return;
    bar = document.createElement('div');
    bar.id = 'lt-page-bar';
    bar.setAttribute('role', 'status');
    bar.innerHTML = '<span class="lt-page-dot"></span><span class="lt-page-text"></span><button type="button" class="lt-page-off">원문만 보기</button>';
    const off = bar.querySelector('.lt-page-off');
    off.addEventListener('click', (e) => { if (e.isTrusted) stop(); });
    // 웹 페이지가 만든 가짜 클릭과 키는 받지 않고, 막대 안의 클릭이 페이지로 가지 않게 한다
    for (const t of ['click', 'keydown']) bar.addEventListener(t, (e) => { if (!e.isTrusted) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
    for (const t of ['click', 'mousedown', 'pointerdown', 'dblclick']) bar.addEventListener(t, (e) => e.stopPropagation());
    const fs = document.fullscreenElement;
    (!fs || fs instanceof HTMLMediaElement ? document.body : fs).appendChild(bar);
  }
  function paint() {
    if (!bar) return;
    const parts = [`페이지 번역 · 문단 ${finished}개`];
    if (running) parts.push('번역 중');
    if (failed) parts.push(`실패 ${failed}개`);
    bar.dataset.state = lastError ? 'error' : running ? 'busy' : 'idle';
    bar.querySelector('.lt-page-text').textContent = lastError ? `${parts.join(' · ')}. ${lastError}` : parts.join(' · ');
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PAGE_TOGGLE') { on ? stop() : start(); sendResponse({ on }); }
  });
})();
