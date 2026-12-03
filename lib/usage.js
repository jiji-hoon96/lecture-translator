// 번역 API 토큰 사용량을 날짜·모델별로 chrome.storage.local 에 누적. translator(기록)와 options(표시)에서 사용.
// 저장 형식: usage = { days: { 'YYYY-MM-DD': { [model]: { calls, input, output } } } }
(function (g) {
  const KEY = 'usage';
  let chain = Promise.resolve(); // 같은 문맥 안의 읽고-쓰기가 겹치지 않게 줄 세움

  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  // 응답 본문의 usage 를 { input, output } 으로. OpenAI 호환과 Anthropic 형식을 둘 다 받는다
  function fromResponse(d) {
    const u = d?.usage;
    if (!u) return null;
    if (u.prompt_tokens != null) return { input: u.prompt_tokens, output: u.completion_tokens || 0 };
    const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    return { input, output: u.output_tokens || 0 };
  }

  function add(model, { input, output }) {
    chain = chain.then(async () => {
      try {
        const { [KEY]: usage = { days: {} } } = await chrome.storage.local.get(KEY);
        const day = (usage.days[dayKey()] ||= {});
        const m = (day[model || '(모델 미지정)'] ||= { calls: 0, input: 0, output: 0 });
        m.calls += 1; m.input += input; m.output += output;
        await chrome.storage.local.set({ [KEY]: usage });
      } catch (e) { console.warn('사용량 기록 실패:', e); }
    });
    return chain;
  }

  // 기간별 합계. since 는 포함할 첫 날짜 키(YYYY-MM-DD), 없으면 전체
  function total(usage, since) {
    const t = { calls: 0, input: 0, output: 0, byModel: {} };
    for (const [day, models] of Object.entries(usage?.days || {})) {
      if (since && day < since) continue;
      for (const [model, m] of Object.entries(models)) {
        const b = (t.byModel[model] ||= { calls: 0, input: 0, output: 0 });
        for (const k of ['calls', 'input', 'output']) { t[k] += m[k]; b[k] += m[k]; }
      }
    }
    return t;
  }

  g.Usage = { KEY, dayKey, fromResponse, add, total };
})(globalThis);
