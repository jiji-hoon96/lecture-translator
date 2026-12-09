// 페이지 스크립트보다 먼저(document_start) 창의 캡처 단계에 키 리스너를 단다.
// 자막 박스와 기록 패널의 입력칸, 버튼, 문장 줄에서 생긴 키는 여기서 멈춰 페이지(플레이어 단축키)에 닿지 않게 하고,
// 확장의 키 처리(content.js 가 __ltKeys 로 등록)만 직접 부른다. 글자 입력과 버튼 누르기 같은 기본 동작은 그대로 일어난다
(() => {
  if (globalThis.__ltKeyGuard === true) return;
  globalThis.__ltKeyGuard = true;
  const CONTROL = 'input, textarea, button, [role="button"]';
  for (const type of ['keydown', 'keyup', 'keypress']) {
    addEventListener(type, (e) => {
      // 웹 페이지가 만든 가짜 키 입력은 확장의 키 처리로 넘기지 않는다
      if (!e.isTrusted) return;
      const el = e.target;
      if (!(el instanceof Element) || el.id === 'lt-overlay' || !el.closest('#lt-panel, #lt-overlay, #lt-region-card, #lt-page-bar') || !el.closest(CONTROL)) return;
      e.stopImmediatePropagation();
      // 자막·기록 패널(content.js)과 화면 번역 카드(region.js)가 각자 등록한 키 처리를 부른다
      for (const fn of [globalThis.__ltKeys, globalThis.__ltRegionKeys]) {
        try { if (typeof fn === 'function') fn(e); } catch (err) { console.warn('[LT]', err); }
      }
    }, true);
  }
})();
