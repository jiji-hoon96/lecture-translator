// 사이트가 내려받는 자막 파일(WebVTT)을 문장 단위로 묶는다. 이 경로에서는 음성 인식을 쓰지 않는다.
// 문장: { vt0, vt1, en, speaker? } (vt0/vt1 은 영상 재생 시각, 초)
(function (g) {
  const MAX_CHARS = 160; // 마침표가 오래 안 나와도 이 길이를 넘으면 끊는다
  const MIN_CHARS = 25; // 이보다 짧으면 마침표가 있어도 다음 큐와 합친다("Right." 같은 맞장구)
  const MAX_GAP_S = 2; // 큐 사이가 이만큼 비면 끊는다

  function seconds(s) {
    const p = s.trim().split(':').map(Number);
    return p.reduce((acc, n) => acc * 60 + n, 0);
  }
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
  const clean = (t) => t.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e) => ENT[e]).replace(/\s+/g, ' ').trim();

  function parseVTT(text) {
    const cues = [];
    for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const [a, b] = lines[i].split('-->');
      const t = clean(lines.slice(i + 1).join(' '));
      if (t) cues.push({ start: seconds(a), end: seconds(b.trim().split(/\s+/)[0]), text: t });
    }
    return cues.sort((x, y) => x.start - y.start);
  }

  // 「>> Will Sentance: ...」 처럼 화자 표시로 시작하는 큐는 새 문장을 연다
  const SPEAKER = /^>>\s*(?:([^:]{1,40}):\s*)?/;
  const ENDS = /[.?!。？！]["')\]」』]?$/;
  // 일본어·중국어·한국어는 글자당 정보량이 많아서 더 짧게 끊는다
  const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

  // 웹 페이지가 내놓은 자막 파일이라 크기에 상한을 둔다. 문장 수와 길이가 끝없으면 미리 번역이 사용자의 API 비용을 끝없이 쓴다.
  // 세 시간 강의도 문장 수천 개 안쪽이다
  const MAX_SENTENCES = 6000;
  const MAX_CUE_CHARS = 1000;
  function toSentences(cues) {
    const out = [];
    let cur = null;
    const close = () => { if (cur) { cur.en = cur.en.trim(); out.push(cur); cur = null; } };
    for (const c of cues) {
      if (out.length >= MAX_SENTENCES) break;
      const m = c.text.match(SPEAKER);
      const text = (m ? c.text.slice(m[0].length) : c.text).slice(0, MAX_CUE_CHARS);
      if (cur && (m || c.start - cur.vt1 > MAX_GAP_S)) close();
      if (!cur) cur = { vt0: c.start, vt1: c.end, en: '' };
      if (m?.[1]) cur.speaker = m[1].trim();
      cur.en += (cur.en ? ' ' : '') + text;
      cur.vt1 = Math.max(cur.vt1, c.end);
      const cjk = CJK.test(cur.en);
      if ((ENDS.test(cur.en) && cur.en.length >= (cjk ? 8 : MIN_CHARS)) || cur.en.length >= (cjk ? 70 : MAX_CHARS)) close();
    }
    if (out.length < MAX_SENTENCES) close();
    return out.filter((s) => s.en);
  }

  // YouTube 자막(timedtext, fmt=json3). events[].segs[].utf8 를 이어 붙인다. 자동 생성 자막은 마침표가 없어 MAX_CHARS 로 끊긴다
  function parseJSON3(text) {
    let data;
    try { data = JSON.parse(text); } catch { return []; }
    const cues = [];
    for (const e of data.events || []) {
      if (!e.segs || e.tStartMs == null) continue;
      const t = clean(e.segs.map((x) => x.utf8 || '').join(''));
      if (!t) continue;
      const start = e.tStartMs / 1000;
      cues.push({ start, end: start + (e.dDurationMs || 2000) / 1000, text: t });
    }
    return cues.sort((x, y) => x.start - y.start);
  }

  g.Captions = { parseVTT, parseJSON3, toSentences };
})(globalThis);
