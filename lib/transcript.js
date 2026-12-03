// 강의 기록(세션) 저장 형식과 SRT/Markdown 변환. content(저장)와 options(내보내기) 양쪽에서 사용.
// 세션: { id, startedAt, endedAt, url, title, topic, rows: [{ id, en, ko, t0, t1, vt0?, vt1? }] }
// t0/t1 은 자막 시작 기준 ms. vt0/vt1 은 그때의 영상 재생 시각(초)이고, 페이지에서 영상을 찾았을 때만 있다.
(function (g) {
  const KEY_PREFIX = 'transcript:';
  const MAX_SESSIONS = 20; // 이보다 많으면 오래된 기록부터 지움
  const MIN_CUE_MS = 1500; // 로컬 Whisper는 짧은 발화에서 t0≈t1 이라 최소 표시 시간을 둠

  const pad = (n, w = 2) => String(n).padStart(w, '0');
  function srtTime(ms) {
    ms = Math.max(0, Math.round(ms));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
  }
  function clockTime(ms) {
    const s = Math.floor(Math.max(0, ms) / 1000);
    const h = Math.floor(s / 3600);
    return (h ? `${h}:` : '') + `${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  }

  // 빈 행은 건너뛰고 시각순 정렬. 모든 행에 영상 시각이 있으면 그것을 기준으로 삼아
  // 영상을 멈추거나 건너뛰어도 내보낸 자막이 영상과 맞는다. 하나라도 없으면 섞지 않고 자막 시작 기준을 쓴다.
  function rowsOf(session) {
    const rows = (session.rows || []).filter((r) => r.en);
    const byVideo = rows.length > 0 && rows.every((r) => r.vt0 != null);
    return rows
      .map((r) => (byVideo
        ? { ...r, t0: Math.round(r.vt0 * 1000), t1: Math.round((r.vt1 ?? r.vt0) * 1000) }
        : r))
      .sort((a, b) => a.t0 - b.t0);
  }

  function toSRT(session) {
    const rows = rowsOf(session);
    return rows.map((r, i) => {
      const next = rows[i + 1];
      let end = Math.max(r.t1, r.t0 + MIN_CUE_MS);
      if (next) end = Math.max(r.t0 + 1, Math.min(end, next.t0)); // 다음 자막과 겹치지 않게
      const text = r.ko ? `${r.en}\n${r.ko}` : r.en;
      return `${i + 1}\n${srtTime(r.t0)} --> ${srtTime(end)}\n${text}\n`;
    }).join('\n');
  }

  const esc = (t) => String(t).replace(/\s*\n\s*/g, ' ').replace(/([\\`*_{}\[\]<>#|~])/g, '\\$1').replace(/^(\d+)\. /, '$1\\. ').replace(/^([-+]) /, '\\$1 ');
  // 모델이 쓴 Markdown 은 살리되, 파일을 열 때 바깥 주소로 요청이 나가는 것(이미지, HTML 태그)은 글자로 바꾼다.
  // 자막에 숨긴 지시로 모델이 ![](https://...) 를 쓰게 만들어 노트 앱에서 열람 여부를 알아내는 것을 막는다
  const safeMd = (t) => String(t).replace(/!\[/g, '!\\[').replace(/</g, '&lt;');
  function toMarkdown(session) {
    const started = new Date(session.startedAt);
    const meta = [
      `- 날짜: ${started.toLocaleString('ko-KR')}`,
      session.url && `- 주소: ${esc(session.url)}`,
      session.topic && `- 주제: ${session.topic}`,
    ].filter(Boolean);
    const head = [`# ${esc(session.title || '강의 기록')}`, '', ...meta, ''];
    const rows = rowsOf(session);
    // 자막 문장은 Markdown 이 아니다. __init__ 이 굵은 글씨가 되거나 <div> 가 사라지지 않게 기호를 이스케이프하고 한 줄로 만든다.
    // 「쉽게 다시 설명」은 모델이 쓴 Markdown(코드 예시 등)이라 그대로 둔다
    const line = (r) => `**[${clockTime(r.t0)}]** ${r.ko ? esc(r.ko) : '(번역 없음)'}\n> ${esc(r.en)}\n${r.explain ? `\n${r.explain.split('\n').map((l) => `> > ${safeMd(l)}`).join('\n')}\n` : ''}`;
    const marked = rows.filter((r) => r.bm);
    const parts = [head.join('\n')];
    // 요약 노트와 북마크가 있으면 전체 기록보다 앞에 둔다. 다시 볼 때 먼저 필요한 것이라서다
    if (session.summary) parts.push(`## 요약 노트\n\n${safeMd(session.summary).replace(/^## /gm, '### ')}\n`);
    if (marked.length) parts.push(`## 북마크\n\n${marked.map(line).join('\n')}`);
    parts.push(`## 전체 기록\n\n${rows.map(line).join('\n')}`);
    return parts.join('\n');
  }

  // 파일 이름에 쓸 수 없는 문자 제거
  function fileName(session, ext) {
    const d = new Date(session.startedAt);
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const title = (session.title || 'lecture').replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 60);
    return `${stamp} ${title}.${ext}`;
  }

  g.Transcript = { KEY_PREFIX, MAX_SESSIONS, toSRT, toMarkdown, fileName };
})(globalThis);
