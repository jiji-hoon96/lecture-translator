// LLM 번역기. OpenAI 호환(OpenAI / vLLM / Ollama / 자체 서버) + Anthropic 지원.
// 용어집 + 직전 문맥 + 강의 주제를 프롬프트에 주입하고, 순서가 섞이지 않도록 직렬 큐로 처리.
(function (g) {
  // 웹 페이지 안(콘텐츠 스크립트)에서는 페이지의 보안 규칙 때문에 번역 서버로 직접 못 보낼 때가 있다(YouTube 등).
  // 그때는 확장의 서비스 워커가 대신 보낸다. 확장 페이지(offscreen, 설정)는 직접 보낸다
  const inPage = typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && !!g.chrome?.runtime?.id;
  async function llmFetch(url, init) {
    // 키를 실은 요청이라 리다이렉트를 따라가지 않는다(다른 서버로 넘어가면 x-api-key 헤더가 그대로 실려 간다)
    if (!inPage) return fetch(url, { ...init, redirect: 'error', credentials: 'omit' });
    const r = await chrome.runtime.sendMessage({ type: 'LLM_FETCH', url, init: { method: init.method, headers: init.headers, body: init.body } });
    if (!r) throw new Error('확장 백그라운드 응답 없음');
    if (r.error) throw new TypeError(r.error);
    return { ok: r.ok, status: r.status, text: async () => r.text, json: async () => JSON.parse(r.text) };
  }

  // 용어 표기 방식. balanced(기본): 코드 이름과 제품 이름만 원문, 한국 개발자가 그렇게 말하는 외래어는 한글로, 나머지는 번역.
  // english: 개발 개념까지 영어로 둔다(예전 기본값). korean: 코드 이름 말고는 최대한 우리말로
  const PROMPT_VERSION = 3; // 지시문을 바꾸면 올린다. 미리 번역 캐시가 이 값으로 갈린다
  const EXAMPLE = {
    en: 'Every request goes through routing first, and latency mostly depends on the cache. For example, if the cache is empty, the first response might be slow.',
    ko: '모든 요청은 먼저 라우팅을 거치고, 지연 시간은 주로 캐시에 달려 있어요. 예를 들어 캐시가 비어 있으면 첫 응답이 느릴 수 있죠.',
  };
  // 값이 영어(한글이 없음)면 원문을 그대로 쓰는 용어다
  const isKeep = (k, v) => !v || !/[\u3131-\u318e\uac00-\ud7a3]/.test(v);
  const reCache = new Map();
  function termRe(k) {
    let re = reCache.get(k);
    if (!re) {
      const esc = k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s-]+/g, '[\\s-]+');
      re = new RegExp(`(^|[^a-z0-9])${esc}(s|es)?(?![a-z0-9])`);
      reCache.set(k, re);
    }
    return re;
  }
  function termRule(style, T, toKo) {
    if (style === 'english') {
      return `2. Keep programming concepts and API names in English (closure, promise, higher-order function). Everyday words such as request, response, cost, latency, intent are still translated into natural ${T}.`;
    }
    const pick = toKo
      ? [
        '2. Terminology. Decide word by word so the subtitle reads as natural Korean:',
        '   a) Keep as written: code identifiers, API, function, library and product names, commands, and acronyms (API, LLM, JSON, CPU).',
        '   b) Use the Hangul loanword only when Korean developers really say it that way (라우팅, 캐시, 프롬프트, 컴포넌트, 토큰, 에이전트).',
        style === 'korean'
          ? '   c) Translate everything else into Korean, including technical concepts that have an accepted Korean term (latency → 지연 시간, intent → 의도, confidence → 신뢰도, inheritance → 상속).'
          : '   c) Translate everything else into natural Korean (latency → 지연 시간, intent → 의도, confidence → 신뢰도, escalate → 사람에게 넘기다, complexity → 복잡도).',
        '   d) Keep an English word only when there is no natural Korean word and a Hangul spelling would be hard to recognize. Never leave everyday English words untranslated.',
      ]
      : [
        `2. Terminology: keep code identifiers, product names and acronyms as written; use the terms ${T}-speaking developers actually say; translate everyday words. Do not leave everyday English words untranslated.`,
      ];
    return pick.join('\n');
  }

  class Translator {
    // termStyle: 용어 표기 방식(balanced, english, korean). 위 termRule 참고
    // sourceLang/targetLang: 강의 언어와 자막 언어(ISO 코드). 기본은 영어 → 한국어
    constructor({ provider, baseUrl, apiKey, model, glossary = {}, topic = '', contextSize = 4, termStyle = 'balanced', sourceLang = 'en', targetLang = 'ko' }) {
      if (!['balanced', 'english', 'korean'].includes(termStyle)) termStyle = 'balanced';
      Object.assign(this, { provider, baseUrl, apiKey, model, glossary, topic, contextSize, termStyle, sourceLang, targetLang });
      const L = (c, fb) => g.Langs?.get(c) || { code: c, en: fb, style: '' };
      this.src = L(sourceLang, 'English');
      this.tgt = L(targetLang, 'Korean');
      this.history = []; // [{en, ko}] en 은 원문, ko 는 번역문(필드 이름은 기존 저장 형식을 따른다)
      this.queue = Promise.resolve();
      this.preconnect();
    }

    // 첫 번역 요청이 TLS 연결까지 맺느라 느려지지 않게 시작할 때 연결만 미리 열어 둔다.
    // 응답은 쓰지 않으므로 no-cors 로 보내고 실패해도 무시한다.
    preconnect() {
      const base = this.provider === 'anthropic'
        ? (this.baseUrl || 'https://api.anthropic.com')
        : (this.baseUrl || 'https://api.openai.com/v1');
      if (!inPage) fetch(base, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' }).catch(() => {});
    }

    // 지시문은 언어와 상관없이 쓰도록 영어로 쓰고, 출력 언어만 바꾼다.
    // transcript=true 면 입력이 음성 인식 결과가 아니라 사람이 다듬은 자막이다.
    // texts 는 이번에 번역할 문장들이다. 용어집은 그 문장에 실제로 나온 용어만 넣는다(요청마다 수백 줄을 보내지 않게)
    systemPrompt({ transcript = false, page = false, texts = [] } = {}) {
      const S = this.src.en, T = this.tgt.en;
      const toKo = this.targetLang === 'ko';
      const hits = this.glossaryFor(texts);
      // 용어집의 값은 한국어 표기다. 번역 언어가 한국어가 아니면 「원문 유지」로 정한 용어만 쓴다
      const lines = hits
        .filter(([k, v]) => toKo || isKeep(k, v))
        .map(([k, v]) => (this.termStyle === 'english' && toKo && !isKeep(k, v) ? `- ${k} → ${k} (or ${v})` : `- ${k} → ${isKeep(k, v) ? k : v}`));
      return [
        page ? `You translate web pages (documentation, articles, course material) for software developers.` : `You are a real-time subtitle translator for software development lectures.`,
        page ? `Translate ${S} paragraphs, headings, list items and table cells from a web page into natural ${T}.` : transcript
          ? `Translate ${S} lecture captions (possibly sentence fragments) into natural ${T} subtitles.`
          : `Translate ${S} speech-recognition output (possibly sentence fragments) into natural ${T} subtitles.`,
        this.topic ? `Lecture topic: ${this.topic}` : '',
        '',
        'Rules:',
        '1. Output only the translation. No explanations, quotes, or preambles.',
        termRule(this.termStyle, T, toKo),
        '3. Code identifiers, commands, file names, and product or library names (React, TypeScript, useEffect, npm, LangChain) stay exactly as written.',
        page ? '4. Trust the words on the page. Do not rewrite or summarize them.' : transcript
          ? '4. Trust the words in the captions. Do not rewrite them.'
          : '4. Words that look like speech-recognition errors should be read as the most plausible technical term given the context (previous subtitles).',
        page ? `5. Keep the meaning complete; do not drop sentences. ${this.tgt.style || ''}`.trim() : `5. Drop spoken fillers ("um", "you know", "right?") and keep it concise. ${this.tgt.style || ''}`.trim(),
        '6. If the input is an incomplete fragment, translate it so it flows on, but do not invent the rest of the sentence.',
        toKo && this.termStyle !== 'english' ? `\nExample:\nSRC: ${EXAMPLE.en}\nOUT: ${EXAMPLE.ko}` : '',
        lines.length ? '\nGlossary (use these renderings when the word is used as a technical term; when it is used in its everyday sense, translate it naturally instead, e.g. "type" meaning kind → 종류):' : '',
        lines.join('\n'),
      ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
    }

    // 문장들에 나온 용어집 항목. 긴 용어부터 보고, 복수형(s, es)도 같은 용어로 본다.
    // 「context (react)」처럼 괄호로 뜻을 가른 항목은 문장이나 강의 주제에 괄호 안의 말이 있을 때만 쓰고, 그때는 괄호 없는 항목보다 앞선다
    glossaryFor(texts) {
      const hay = texts.join('\n').toLowerCase();
      if (!hay) return [];
      const topic = (this.topic || '').toLowerCase();
      const out = [], used = new Set();
      for (const { key, base, qual, value } of this.glossaryEntries()) {
        if (out.length >= 40) break;
        if (used.has(base) || !termRe(base).test(hay)) continue;
        if (qual && !hay.includes(qual) && !topic.includes(qual)) continue;
        used.add(base);
        out.push([qual ? base : key, value]);
      }
      return out;
    }
    glossaryEntries() {
      this._entries ??= Object.entries(this.glossary || {})
        .filter(([k, v]) => !k.startsWith('_') && typeof v === 'string')
        .map(([key, value]) => { const m = key.match(/^(.*?)\s*\(([^)]+)\)$/); return { key, value, base: (m ? m[1] : key).toLowerCase(), qual: m ? m[2].toLowerCase() : '' }; })
        // 뜻을 가른 항목을 먼저 보고, 그다음 긴 용어부터
        .sort((a, b) => (b.qual ? 1 : 0) - (a.qual ? 1 : 0) || b.base.length - a.base.length);
      return this._entries;
    }

    userPrompt(text) {
      const ctx = this.history.slice(-this.contextSize)
        .map((h) => `SRC: ${h.en}\nOUT: ${h.ko}`).join('\n');
      return `${ctx ? `[Previous subtitles]\n${ctx}\n\n` : ''}[Translate]\n${text}`;
    }

    translate(text) {
      const run = () => this._call(text).then((ko) => {
        ko = ko.trim().replace(/^["'「]|["'」]$/g, '');
        this.history.push({ en: text, ko });
        if (this.history.length > 20) this.history.shift();
        return ko;
      });
      this.queue = this.queue.then(run, run);
      return this.queue;
    }

    _call(text) { return this._request(this.systemPrompt({ texts: [text, ...this.history.slice(-this.contextSize).map((h) => h.en)] }), this.userPrompt(text), 400); }

    // 자막 파일 모드: 여러 문장을 한 번에 번역한다. 실시간 큐(history)와 섞지 않는다.
    // context: 바로 앞 문장들의 [{en, ko}]. 돌려받은 개수가 다르면 반으로 나눠 다시 요청한다
    // page: 페이지 전체 번역(page.js)에서 부를 때. 지시문을 웹 페이지 글에 맞춘다
    async translateBatch(lines, context = [], { page = false } = {}) {
      const sys = this.systemPrompt({ transcript: !page, page, texts: lines }) + [
        '',
        '',
        'Batch mode:',
        '- The input is JSON like {"1": "...", "2": "..."}. Output only a JSON object with the same keys.',
        '- Translate each item on its own. Do not merge, split, or skip items.',
        '- If an item stops mid-sentence, translate only that range. Use neighboring items only as context.',
      ].join('\n');
      const ctx = context.filter((c) => c.ko).map((c) => `SRC: ${c.en}\nOUT: ${c.ko}`).join('\n');
      const input = Object.fromEntries(lines.map((l, i) => [String(i + 1), l]));
      const user = `${ctx ? `[Previous subtitles]\n${ctx}\n\n` : ''}[Translate JSON]\n${JSON.stringify(input)}`;
      let out = null;
      try {
        // 출력 길이는 문장마다 250 토큰을 잡고, 긴 단락은 글자 수에 맞춰 늘린다(서비스 워커가 8000 을 넘으면 거절한다)
        const raw = await this._request(sys, user, Math.min(8000, 300 + lines.reduce((n, l) => n + Math.max(250, Math.ceil(l.length * 0.9)), 0)));
        const obj = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
        out = lines.map((_, i) => obj[String(i + 1)]);
        if (out.some((t) => typeof t !== 'string' || !t.trim())) out = null;
      } catch (e) {
        if (lines.length === 1 || /^LLM (4\d\d)/.test(e.message)) throw e; // 키·모델 오류는 나눠도 같다
      }
      if (out) return out.map((t) => t.trim());
      if (lines.length === 1) throw new Error('번역 응답 형식 오류');
      const half = Math.ceil(lines.length / 2);
      const a = await this.translateBatch(lines.slice(0, half), context, { page });
      const b = await this.translateBatch(lines.slice(half), lines.slice(0, half).map((en, i) => ({ en, ko: a[i] })).slice(-3), { page });
      return [...a, ...b];
    }

    // 기록 패널의 「쉽게 다시 설명」. 번역은 됐는데 개념이 이해되지 않는 문장을 앞뒤 문맥과 함께 풀어 준다
    async explain(en, ko, context = []) {
      const T = this.tgt.en;
      const sys = [
        'You are a teaching assistant helping a developer follow a software development lecture.',
        this.topic ? `Lecture topic: ${this.topic}` : '',
        `Explain what the selected sentence means and the concept inside it in 3-5 simple sentences, written in ${T}.`,
        `Add one short code example if it helps. Keep code identifiers and product names as written, and translate everyday words. ${this.tgt.style || ''}`.trim(),
        'Write only the explanation, no preamble.',
      ].filter(Boolean).join('\n');
      const ctx = context.map((c) => `SRC: ${c.en}${c.ko ? `\nOUT: ${c.ko}` : ''}`).join('\n');
      const user = `${ctx ? `[Surrounding context]\n${ctx}\n\n` : ''}[Sentence to explain]\nSRC: ${en}${ko ? `\nOUT: ${ko}` : ''}`;
      return (await this._request(sys, user, 700)).trim();
    }

    // 강의 하나의 요약 노트. 긴 강의는 앞부분부터 대략 6만 자까지만 보낸다
    async summarize(rows, title = '') {
      const T = this.tgt.en;
      const sys = [
        'You turn a software development lecture transcript into study notes.',
        `Write in ${T}, as Markdown. Keep code identifiers and product names as written, and translate everyday words.`,
        `Sections, with headings written in ${T}: a one-sentence summary; 3-7 key concepts as bullets (1-2 sentences each); code or rules worth remembering (only if any); 2-3 things to look up next. Use "## " for headings.`,
        'Do not invent anything that is not in the transcript.',
      ].join('\n');
      let body = '', used = 0;
      for (const r of rows) {
        const line = `[${Math.floor((r.vt0 ?? r.t0 / 1000) / 60)}m] ${r.ko || r.en}\n`;
        if (used + line.length > 60000) break;
        body += line; used += line.length;
      }
      return (await this._request(sys, `${title ? `Lecture title: ${title}\n\n` : ''}[Transcript]\n${body}`, 2000)).trim();
    }

    // 화면 범위 번역. 잘라 낸 화면(이미지 data URL)을 모델이 직접 읽고 번역한다. 글자가 없으면 빈 문자열을 돌려준다
    // figures: 고른 범위 안의 그림 위치(범위 기준 0~1 비율). 페이지 요소에서 잰 값이라 정확하다.
    // 모델은 읽는 순서에서 각 그림이 놓일 자리에 [[figure n]] 줄을 넣기만 하고, 그림은 카드가 잘라 둔 것을 넣는다
    async translateImage(dataUrl, figures = []) {
      const T = this.tgt.en;
      const toKo = this.targetLang === 'ko';
      const sys = [
        'You read the text in a screenshot taken from a software development lecture (a slide, code, a diagram, or a web page) and translate it.',
        `Translate all readable text into natural ${T}. Every sentence in your answer must be written in ${T}; never copy a sentence in the original language unchanged (code, names, handles and URLs stay as they are).`,
        this.topic ? `Lecture topic: ${this.topic}` : '',
        '',
        'Rules:',
        '1. Output only the translation (in ' + T + '), formatted with this small Markdown subset and nothing else: "# ", "## ", "### " for titles and headings; **bold** and *italic* where the original text is bold or italic; `backticks` for inline code; "- " or "1. " for list items; "> " for quotes; fenced code blocks (```) for code; Markdown pipe tables for tables, with the header row and the cell text translated. No links, images, or HTML. No explanations or preambles, and do not wrap the whole answer in a code fence.',
        termRule(this.termStyle, T, toKo),
        '3. Keep the reading order and structure: one Markdown block per heading, paragraph, list or code block, with a blank line between blocks. Do not add emphasis that is not in the original.',
        '4. Code stays exactly as written. Translate only the comments and string messages meant for people, and keep code lines in their original order.',
        `5. Text that is already in ${T} stays as it is. Skip page and player UI: buttons, menus, icons, profile pictures, like/repost/view counts, timestamps, and links such as "Show translation". Do not turn icons into emoji.`,
        `6. If there is no readable text, output exactly ${Translator.NO_TEXT}`,
        figures.length ? '7. The screenshot contains figures (pictures, charts, diagrams) listed in the request with their positions. Where each figure sits in the reading order, output a line containing only its marker, such as [[figure 1]]. Do not describe the picture. If the figure itself contains readable text (chart axis labels, legend, diagram labels), put its translation in one short paragraph right after the marker. Use each marker once.' : '',
      ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
      const where = figures.map((f) => `[[figure ${f.n}]] at left ${f.x}, top ${f.y}, width ${f.w}, height ${f.h} (fractions of the image size)`).join('\n');
      const ask = figures.length ? `Translate the text in this image.\nFigures:\n${where}` : 'Translate the text in this image.';
      const out = (await this._request(sys, { text: ask, image: dataUrl }, 2500)).trim();
      // 모델이 답 전체를 ```markdown 으로 감싸 오면 벗긴다. 코드 블록 자체는 남긴다
      return out.includes(Translator.NO_TEXT) ? '' : out.replace(/^```(?:markdown|md)\n([\s\S]*?)\n```$/, '$1');
    }

    // 설정 화면의 「연결 시험」에서 모델이 이미지를 읽는지 본다. 글자 하나 그린 그림을 보내 읽은 글자를 돌려받는다
    async pingImage(dataUrl, word) {
      const out = await this._request('Reply with only the word you see in the image, in capital letters.', { text: 'What word is in this image?', image: dataUrl }, 10);
      return out.toUpperCase().includes(word);
    }

    // 설정 화면의 「연결 시험」. 짧은 요청 하나를 보내고 걸린 시간을 돌려준다
    async ping() {
      const t = performance.now();
      const out = await this._request('Reply with the single word OK.', 'ping', 5);
      return { ms: Math.round(performance.now() - t), reply: out.trim() };
    }

    // user 는 문자열이거나, 이미지를 같이 보낼 때 { text, image } 다(image 는 data:image/...;base64 주소)
    async _request(system, user, maxTokens) {
      const img = typeof user === 'object' && user ? user : null;
      if (this.provider === 'anthropic') {
        // Base URL 끝의 / 나 /v1 은 떼고 붙인다(https://gw/ → //v1, https://gw/v1 → /v1/v1 이 되지 않게)
        const base = (this.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '').replace(/\/v1$/, '');
        const r = await llmFetch(base + '/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': this.apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({
            // 최신 Claude 모델은 temperature 를 받지 않아(400) 보내지 않는다
            model: this.model, max_tokens: maxTokens,
            system,
            messages: [{ role: 'user', content: img ? anthropicParts(img) : user }],
          }),
        });
        if (!r.ok) throw new Error(`LLM ${r.status}: ${(await r.text()).slice(0, 200)}`);
        const d = await r.json();
        this.recordUsage(d);
        return d.content?.map((c) => c.text || '').join('') || '';
      }
      // OpenAI 호환
      const r = await llmFetch((this.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({
          model: this.model, temperature: 0.2, max_tokens: maxTokens,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: img ? [{ type: 'text', text: img.text }, { type: 'image_url', image_url: { url: img.image } }] : user },
          ],
        }),
      });
      if (!r.ok) throw new Error(`LLM ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const d = await r.json();
      this.recordUsage(d);
      return d.choices?.[0]?.message?.content || '';
    }

    recordUsage(d) {
      const u = g.Usage?.fromResponse(d);
      if (u) g.Usage.add(this.model, u);
    }
  }
  function anthropicParts({ text, image }) {
    const m = /^data:(image\/[a-z+]+);base64,(.*)$/s.exec(image);
    if (!m) throw new Error('이미지 형식이 아닙니다');
    return [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }, { type: 'text', text }];
  }
  Translator.PROMPT_VERSION = PROMPT_VERSION;
  Translator.NO_TEXT = '[NO_TEXT]';
  g.Translator = Translator;
})(globalThis);
