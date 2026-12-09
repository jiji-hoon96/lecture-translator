// 화면 범위 번역. 페이지를 어둡게 덮고 마우스로 사각형을 끌어 고르면, 서비스 워커가 보이는 화면을 찍고
// 여기서 고른 범위만 잘라 번역 모델에 보낸다(모델이 이미지를 직접 읽는다). 결과는 고른 범위 옆 카드로 보여 준다
(() => {
  if (globalThis.__ltRegion === true) return;
  globalThis.__ltRegion = true;

  // Anthropic 이 권하는 긴 변 길이. 이보다 크면 모델 쪽에서 줄이므로 미리 줄여 보낸다
  const MAX_EDGE = 1568;
  const MIN_SIZE = 12;
  let mask = null, card = null, translator = null, job = 0;
  // 카드에 보이는 번역의 Markdown 원문. 「복사」는 이것을 복사한다
  let mdText = '';
  // 사용자가 카드를 끌어 옮겼으면 결과가 도착해도 고른 범위 옆으로 되돌리지 않는다
  let moved = false;

  // 전체화면 요소가 <video> 자체면 자식을 그리지 않으므로 그때는 body 에 둔다(content.js 의 uiRoot 와 같은 규칙)
  function root() {
    const fs = document.fullscreenElement;
    return !fs || fs instanceof HTMLMediaElement ? document.body : fs;
  }
  async function getTranslator() {
    if (translator) return translator;
    const st = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (!st?.llmModel) throw new Error('설정에서 번역 모델을 먼저 정하세요.');
    translator = new globalThis.Translator({ provider: st.llmProvider, baseUrl: st.llmBaseUrl, apiKey: st.llmKey, model: st.llmModel, topic: st.topic, termStyle: st.termStyle, sourceLang: st.sourceLang, targetLang: st.targetLang });
    return translator;
  }
  chrome.storage.onChanged.addListener((c, area) => {
    if (area === 'local' && ['llmProvider', 'llmBaseUrl', 'llmKey', 'llmModel', 'topic', 'termStyle', 'sourceLang', 'targetLang'].some((k) => c[k])) translator = null;
  });

  // ── 범위 고르기
  function startSelect() {
    if (mask) return;
    mask = document.createElement('div');
    mask.id = 'lt-region-mask';
    mask.innerHTML = '<div class="lt-region-hint">번역할 범위를 끌어서 고르세요 · Esc 취소</div><div class="lt-region-rect" hidden></div>';
    const rectEl = mask.querySelector('.lt-region-rect');
    let x0 = 0, y0 = 0, dragging = false;
    const box = (e) => ({ left: Math.min(x0, e.clientX), top: Math.min(y0, e.clientY), width: Math.abs(e.clientX - x0), height: Math.abs(e.clientY - y0) });
    mask.addEventListener('pointerdown', (e) => {
      if (!e.isTrusted) return; // 웹 페이지가 만든 가짜 마우스 이벤트로 범위를 고르지 못하게
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      x0 = e.clientX; y0 = e.clientY;
      mask.setPointerCapture(e.pointerId);
      mask.classList.add('lt-dragging');
      Object.assign(rectEl.style, { left: x0 + 'px', top: y0 + 'px', width: '0px', height: '0px' });
      rectEl.hidden = false;
    });
    mask.addEventListener('pointermove', (e) => {
      if (!e.isTrusted) return;
      if (!dragging) return;
      const b = box(e);
      Object.assign(rectEl.style, { left: b.left + 'px', top: b.top + 'px', width: b.width + 'px', height: b.height + 'px' });
    });
    mask.addEventListener('pointerup', (e) => {
      if (!e.isTrusted) return;
      if (!dragging) return;
      dragging = false;
      const b = box(e);
      endSelect();
      if (b.width < MIN_SIZE || b.height < MIN_SIZE) return;
      translateRect(b);
    });
    // 창 캡처 단계에서 키를 받아 Esc 로 취소한다. 고르는 동안 다른 키는 페이지(플레이어 단축키)에 넘기지 않는다
    addEventListener('keydown', onSelectKey, true);
    root().appendChild(mask);
  }
  function onSelectKey(e) {
    if (!mask) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (e.key === 'Escape') endSelect();
  }
  function endSelect() {
    removeEventListener('keydown', onSelectKey, true);
    mask?.remove();
    mask = null;
  }

  // ── 고른 범위 안의 그림 찾기. 페이지 요소의 실제 위치를 재므로 모델이 좌표를 짐작할 필요가 없다.
  // 범위를 거의 다 덮는 그림(슬라이드 사진 한 장 등)은 글을 읽어야 할 대상이라 그림으로 떼지 않는다. 영상은 늘 글로 읽는다
  const FIG = 'img, svg, canvas, picture, [role="img"]';
  // 아이콘과 프로필 사진은 그림으로 떼지 않는다. 짧은 변이 96px 보다 작거나 동그랗게 잘린 것은 건너뛴다
  const MAX_FIGS = 6, MIN_FIG = 96;
  // 프로필 사진은 대개 그림이나 그 바깥 상자를 동그랗게 자른다(border-radius 50%)
  function isRound(el) {
    for (let e = el, i = 0; e && i < 4; e = e.parentElement, i++) {
      const r = getComputedStyle(e).borderTopLeftRadius, w = e.getBoundingClientRect().width;
      if (r.endsWith('%') ? parseFloat(r) >= 40 : parseFloat(r) >= w * 0.4 && w > 0) return true;
    }
    return false;
  }
  function findFigures(sel) {
    const area = sel.width * sel.height, found = [];
    for (const el of document.querySelectorAll(FIG)) {
      if (el.closest('[id^="lt-"]') || found.some((f) => f.el.contains(el) || el.contains(f.el))) continue;
      const r = el.getBoundingClientRect();
      const left = Math.max(r.left, sel.left), top = Math.max(r.top, sel.top);
      const right = Math.min(r.right, sel.left + sel.width), bottom = Math.min(r.bottom, sel.top + sel.height);
      const w = right - left, h = bottom - top;
      if (w < MIN_FIG || h < MIN_FIG) continue;
      // 그림의 절반 넘게 범위 안에 들어와야 하고, 범위의 85% 넘게 덮으면 그림이 아니라 읽을 화면으로 본다
      if (w * h < r.width * r.height * 0.5 || w * h > area * 0.85) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
      if (isRound(el)) continue;
      found.push({ el, rect: { left, top, width: w, height: h } });
      if (found.length >= MAX_FIGS) break;
    }
    // 읽는 순서(위에서 아래, 같은 줄이면 왼쪽부터)로 번호를 매긴다
    found.sort((a, b) => (Math.abs(a.rect.top - b.rect.top) < 8 ? a.rect.left - b.rect.left : a.rect.top - b.rect.top));
    const f2 = (v) => Math.round(v * 100) / 100;
    return found.map((f, i) => ({
      n: i + 1, rect: f.rect,
      x: f2((f.rect.left - sel.left) / sel.width), y: f2((f.rect.top - sel.top) / sel.height),
      w: f2(f.rect.width / sel.width), h: f2(f.rect.height / sel.height),
    }));
  }

  // ── 찍고 자르기
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  // 고른 범위는 모델에 보낼 사진(url)으로, 그 안의 그림은 카드에 넣을 사진(crops)으로 같은 화면 사진에서 자른다
  async function capture(rect, figures = []) {
    // 확장이 띄운 것(카드, 자막 박스, 기록 패널, 버튼)이 사진에 찍히지 않게 잠깐 숨기고 두 프레임 기다린다.
    // 자막 박스는 슬라이드 위에 있는 일이 많아서, 숨기지 않으면 한국어 자막이 「번역」에 섞여 돌아온다
    const ours = [card, ...['lt-overlay', 'lt-panel', 'lt-panel-btn', 'lt-fallback-btn'].map((id) => document.getElementById(id))].filter(Boolean);
    const was = ours.map((el) => el.style.visibility);
    let r;
    try {
      ours.forEach((el) => { el.style.visibility = 'hidden'; });
      await nextFrame();
      r = await chrome.runtime.sendMessage({ type: 'CAPTURE_TAB' });
    } finally {
      // 찍기가 실패해도 되돌린다. 안 그러면 오류를 적은 카드가 숨은 채로 남는다
      ours.forEach((el, i) => { el.style.visibility = was[i]; });
    }
    if (!r?.dataUrl) throw new Error(r?.error || '화면을 찍지 못했습니다.');
    const img = new Image();
    img.src = r.dataUrl;
    await img.decode();
    // 찍힌 그림은 기기 픽셀 크기다. 창 크기와의 비율로 CSS 좌표를 바꾼다
    const scale = img.naturalWidth / innerWidth;
    const sx = Math.round(rect.left * scale), sy = Math.round(rect.top * scale);
    const sw = Math.round(rect.width * scale), sh = Math.round(rect.height * scale);
    const url = crop(img, sx, sy, sw, sh, MAX_EDGE, 4_000_000);
    const crops = figures.map((f) => crop(img, Math.round(f.rect.left * scale), Math.round(f.rect.top * scale), Math.round(f.rect.width * scale), Math.round(f.rect.height * scale), 1200, 1_500_000));
    return { url, crops };
  }
  function crop(img, sx, sy, sw, sh, maxEdge, maxLen) {
    const k = Math.min(1, maxEdge / Math.max(sw, sh));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sw * k));
    canvas.height = Math.max(1, Math.round(sh * k));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    // 글자 사진은 PNG 가 선명하다. 너무 크면(모델 쪽 이미지 한 장 5MB 한도, 카드 그림은 가볍게) JPEG 로 바꾼다
    const png = canvas.toDataURL('image/png');
    return png.length > maxLen ? canvas.toDataURL('image/jpeg', 0.88) : png;
  }

  async function translateRect(rect) {
    const my = ++job;
    showCard(rect, { state: 'busy', text: '화면을 읽고 번역하는 중…' });
    try {
      const figures = findFigures(rect);
      const { url, crops } = await capture(rect, figures);
      if (my !== job) return;
      const tr = await getTranslator();
      const text = await tr.translateImage(url, figures);
      if (my !== job) return;
      // 글이 없어도 그림이 있으면 그림만이라도 보여 준다
      showCard(rect, text || crops.length ? { state: 'done', text, figs: crops } : { state: 'error', text: '고른 범위에서 글자를 찾지 못했습니다. 조금 더 넓게 골라 보세요.' });
    } catch (e) {
      if (my !== job) return;
      showCard(rect, { state: 'error', text: readable(String(e.message || e)) });
    }
  }
  function readable(m) {
    if (/LLM 400/.test(m) && /image|vision|multimodal|content/i.test(m)) return `지금 번역 모델은 이미지를 받지 않습니다. 설정에서 이미지를 읽는 모델로 바꾸세요. (${m.slice(0, 120)})`;
    if (/LLM 401|LLM 403/.test(m)) return '번역 API 키가 맞지 않거나 권한이 없습니다. 설정의 「연결 시험」을 눌러 보세요.';
    if (/LLM 429/.test(m)) return '번역 요청 한도나 예산을 넘었습니다. 잠시 뒤 다시 해 보세요.';
    if (/Extension context invalidated/.test(m)) return '확장을 다시 불러와서 이 탭과 연결이 끊겼습니다. 탭을 새로 고친 뒤 다시 해 보세요.';
    return m;
  }

  // ── 결과 카드
  function showCard(rect, { state, text, figs = [] }) {
    if (!card) {
      card = document.createElement('div');
      card.id = 'lt-region-card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-label', '화면 번역');
      card.tabIndex = -1;
      card.innerHTML = '<div class="lt-region-head"><span class="lt-region-title">화면 번역</span><button type="button" class="lt-region-copy">복사</button><button type="button" class="lt-region-close" aria-label="닫기">×</button></div><div class="lt-region-body" aria-live="polite"></div>';
      card.querySelector('.lt-region-close').onclick = closeCard;
      card.querySelector('.lt-region-copy').onclick = async (e) => {
        const btn = e.currentTarget;
        const body = card.querySelector('.lt-region-body');
        const plain = mdText || body.textContent;
        try {
          // 그림이 있으면 HTML 도 함께 넣어서, 문서 편집기에 붙이면 그림까지 들어가게 한다. 안 되면 Markdown 글만 넣는다
          if (body.querySelector('img') && globalThis.ClipboardItem) {
            await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([plain], { type: 'text/plain' }), 'text/html': new Blob([body.innerHTML], { type: 'text/html' }) })]).catch(() => navigator.clipboard.writeText(plain));
          } else await navigator.clipboard.writeText(plain);
          btn.textContent = '복사함';
        }
        catch { btn.textContent = '복사 실패'; }
        setTimeout(() => { btn.textContent = '복사'; }, 1500);
      };
      // 키 가드(lib/keyguard.js)가 있으면 __ltRegionKeys 로, 없으면 이 리스너로 받는다. 둘 중 한쪽만 돈다
      card.addEventListener('keydown', onCardKey);
      // 카드 안에서 생긴 클릭과 휠이 페이지(플레이어)로 가지 않게 한다
      for (const t of ['click', 'mousedown', 'pointerdown', 'dblclick', 'wheel']) card.addEventListener(t, (e) => e.stopPropagation());
      for (const t of ['click', 'keydown']) card.addEventListener(t, (e) => { if (!e.isTrusted) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
      makeDraggable(card.querySelector('.lt-region-head'));
      // 카드 밖을 누르면 닫는다. click 이 아니라 pointerdown 을 캡처 단계에서 본다.
      // click 으로 보면 범위를 고른 마우스를 뗄 때의 클릭이 카드가 뜨자마자 닫아 버린다
      document.addEventListener('pointerdown', onOutside, true);
      moved = false;
    }
    card.dataset.state = state;
    const body = card.querySelector('.lt-region-body');
    // 결과는 Markdown 으로 받아 몇 가지 꾸밈만 그린다. 진행 문구와 오류는 글자 그대로 둔다
    mdText = state === 'done' ? text.replace(FIG_LINE, (_, n) => `[그림 ${n}]`) : '';
    body.classList.toggle('lt-md', state === 'done');
    if (state === 'done') body.replaceChildren(...renderMarkdown(text, figs));
    else body.textContent = text;
    card.querySelector('.lt-region-copy').hidden = state !== 'done';
    if (card.parentNode !== root()) root().appendChild(card);
    if (moved) clampCard(); else place(rect);
    // 그림은 늦게 읽혀서 카드 높이가 나중에 늘어난다. 다 읽으면 자리를 다시 잡는다(사용자가 옮긴 카드는 화면 안으로만 당긴다)
    const imgs = [...body.querySelectorAll('img')];
    if (imgs.length) {
      const mine = card;
      Promise.all(imgs.map((i) => i.decode().catch(() => {}))).then(() => { if (card === mine) { if (moved) clampCard(); else place(rect); } });
    }
    // 키보드(Esc)로 닫을 수 있게 포커스는 옮기되, 버튼이 아니라 카드 자체에 둔다. 버튼에 두면 Alt+S 로 연 뒤라 포커스 테두리가 버튼에 생긴다
    if (state !== 'busy') card.focus({ preventScroll: true });
  }
  // ── 작은 Markdown 그리기. 제목(# ~ ###), 목록, 코드 블록, 인용, 단락과 굵게, 기울임, 인라인 코드만 다룬다.
  // 모델 응답은 믿지 않는 글이라 innerHTML 을 쓰지 않고 요소를 만들어 textContent 로만 채운다. 링크와 그림은 만들지 않는다
  const LIST = /^\s*([-*+]|\d+[.)])\s+/;
  const FIG_LINE = /^\s*\[\[\s*figure\s+(\d+)\s*\]\]\s*$/gim;
  const IS_FIG = /^\s*\[\[\s*figure\s+(\d+)\s*\]\]\s*$/i;
  const TABLE_ROW = /^\s*\|.*\|\s*$/;
  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const BLOCK_START = /^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s|\s*\||\s*\[\[\s*figure)/i;
  const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  function inline(parent, text) {
    const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)/g;
    let i = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > i) parent.append(text.slice(i, m.index));
      const t = m[0];
      const tag = t[0] === '`' ? 'code' : t.startsWith('**') || t.startsWith('__') ? 'strong' : 'em';
      const el = document.createElement(tag);
      el.textContent = tag === 'strong' ? t.slice(2, -2) : t.slice(1, -1);
      parent.append(el);
      i = m.index + t.length;
    }
    if (i < text.length) parent.append(text.slice(i));
  }
  // figs: 카드가 잘라 둔 그림(data:image URL). [[figure n]] 줄 자리에 넣고, 모델이 빠뜨린 그림은 맨 끝에 붙인다
  function renderMarkdown(md, figs = []) {
    const out = [], lines = md.replace(/\r/g, '').split('\n'), used = new Set();
    const figure = (n) => {
      const src = figs[n - 1];
      if (!src || used.has(n) || !/^data:image\/(png|jpeg);base64,/.test(src)) return null;
      used.add(n);
      const f = document.createElement('figure'), im = document.createElement('img');
      im.src = src; im.alt = `그림 ${n}`; im.draggable = false;
      f.append(im);
      return f;
    };
    const el = (tag, text) => { const e = document.createElement(tag); if (text != null) inline(e, text); return e; };
    for (let k = 0; k < lines.length;) {
      const l = lines[k];
      if (!l.trim()) { k++; continue; }
      if (/^```/.test(l)) {
        const buf = [];
        for (k++; k < lines.length && !/^```/.test(lines[k]); k++) buf.push(lines[k]);
        k++;
        const pre = document.createElement('pre'), code = document.createElement('code');
        code.textContent = buf.join('\n');
        pre.append(code);
        out.push(pre);
        continue;
      }
      const fm = l.match(IS_FIG);
      if (fm) { const f = figure(Number(fm[1])); if (f) out.push(f); k++; continue; }
      if (TABLE_ROW.test(l) && TABLE_SEP.test(lines[k + 1] || '')) {
        const table = document.createElement('table'), thead = document.createElement('thead'), tbody = document.createElement('tbody');
        const tr = (row, tag) => { const r = document.createElement('tr'); for (const c of cells(row)) { const td = document.createElement(tag); inline(td, c); r.append(td); } return r; };
        thead.append(tr(l, 'th'));
        for (k += 2; k < lines.length && TABLE_ROW.test(lines[k]); k++) tbody.append(tr(lines[k], 'td'));
        table.append(thead, tbody);
        const wrap = document.createElement('div');
        wrap.className = 'lt-table';
        wrap.append(table);
        out.push(wrap);
        continue;
      }
      const h = l.match(/^(#{1,6})\s+(.*)$/);
      if (h) { out.push(el('h' + Math.min(3, h[1].length), h[2].replace(/\s+#+\s*$/, ''))); k++; continue; }
      if (LIST.test(l)) {
        const list = document.createElement(/^\s*\d/.test(l) ? 'ol' : 'ul');
        for (; k < lines.length && LIST.test(lines[k]); k++) list.append(el('li', lines[k].replace(LIST, '')));
        out.push(list);
        continue;
      }
      if (/^>\s?/.test(l)) {
        const buf = [];
        for (; k < lines.length && /^>\s?/.test(lines[k]); k++) buf.push(lines[k].replace(/^>\s?/, ''));
        out.push(el('blockquote', buf.join(' ')));
        continue;
      }
      // 단락 안의 줄바꿈은 그대로 살린다(슬라이드의 줄 나눔이 뜻을 가질 때가 있다)
      const p = document.createElement('p');
      // 첫 줄은 늘 먹는다. 표 줄이나 그림 표시처럼 생겼지만 형식이 틀린 줄에서 멈춰 같은 줄을 계속 도는 일이 없게
      for (let first = true; k < lines.length && lines[k].trim() && (first || !BLOCK_START.test(lines[k])); k++, first = false) {
        if (!first) p.append(document.createElement('br'));
        inline(p, lines[k]);
      }
      out.push(p);
    }
    for (let n = 1; n <= figs.length; n++) { const f = figure(n); if (f) out.push(f); }
    return out;
  }

  // 고른 범위의 오른쪽, 왼쪽, 아래, 위 순서로 자리가 있는 곳에 둔다. 어디에도 없으면 화면 안으로 당긴다
  function place(rect) {
    const gap = 10, pad = 8;
    const w = Math.min(420, innerWidth - pad * 2);
    card.style.width = w + 'px';
    const h = Math.min(card.offsetHeight, innerHeight - pad * 2);
    let left, top;
    if (rect.left + rect.width + gap + w <= innerWidth - pad) { left = rect.left + rect.width + gap; top = rect.top; }
    else if (rect.left - gap - w >= pad) { left = rect.left - gap - w; top = rect.top; }
    else if (rect.top + rect.height + gap + h <= innerHeight - pad) { left = rect.left; top = rect.top + rect.height + gap; }
    else { left = rect.left; top = rect.top - gap - h; }
    card.style.left = Math.max(pad, Math.min(left, innerWidth - w - pad)) + 'px';
    card.style.top = Math.max(pad, Math.min(top, innerHeight - h - pad)) + 'px';
  }
  // 머리줄을 끌어 카드를 옮긴다. 버튼 위에서 누른 것은 버튼 누르기로 둔다
  function makeDraggable(head) {
    let dx = 0, dy = 0, dragging = false;
    head.addEventListener('pointerdown', (e) => {
      if (!e.isTrusted || e.button !== 0 || e.target.closest('button')) return;
      e.preventDefault();
      const r = card.getBoundingClientRect();
      dx = e.clientX - r.left; dy = e.clientY - r.top;
      dragging = true;
      head.setPointerCapture(e.pointerId);
      card.classList.add('lt-moving');
    });
    head.addEventListener('pointermove', (e) => {
      if (!e.isTrusted || !dragging) return;
      moved = true;
      card.style.left = e.clientX - dx + 'px';
      card.style.top = e.clientY - dy + 'px';
      clampCard();
    });
    const end = (e) => { if (!dragging) return; dragging = false; card?.classList.remove('lt-moving'); try { head.releasePointerCapture(e.pointerId); } catch {} };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  }
  // 옮긴 카드가 화면 밖으로 나가지 않게 당긴다. 머리줄이 보여야 다시 잡을 수 있다
  function clampCard() {
    const pad = 8, r = card.getBoundingClientRect();
    card.style.left = Math.max(pad, Math.min(r.left, innerWidth - r.width - pad)) + 'px';
    card.style.top = Math.max(pad, Math.min(r.top, innerHeight - Math.min(r.height, 40) - pad)) + 'px';
  }
  function onOutside(e) {
    if (!e.isTrusted || !card || card.contains(e.target)) return;
    // 범위를 다시 고르는 막 위를 누른 것은 새 범위 고르기라서 여기서 닫지 않는다(고르면 카드를 새로 채운다)
    if (mask && mask.contains(e.target)) return;
    closeCard();
  }
  function onCardKey(e) {
    if (e.type === 'keydown' && e.key === 'Escape' && card?.contains(e.target)) closeCard();
  }
  globalThis.__ltRegionKeys = onCardKey;
  function closeCard() {
    job++;
    document.removeEventListener('pointerdown', onOutside, true);
    card?.remove();
    card = null;
    moved = false;
  }
  document.addEventListener('fullscreenchange', () => { endSelect(); if (card) root().appendChild(card); });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'REGION_START') startSelect();
  });
})();
