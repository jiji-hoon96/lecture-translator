// 원본(강의) 언어와 번역 언어 목록. code 는 Whisper·Deepgram·YouTube 가 쓰는 ISO 639-1 코드다.
// en 은 프롬프트에 넣는 영어 이름, style 은 그 언어 자막의 말투 지시
(function (g) {
  // auto 는 강의 언어에서만 고른다. 음성 인식과 YouTube 자동 생성 자막이 실제 언어를 알려 준다
  const AUTO = { code: 'auto', label: '자동 감지', en: 'original-language', style: '' };
  const LANGS = [
    { code: 'en', label: '영어', en: 'English', style: 'Natural, concise subtitle English.' },
    { code: 'ko', label: '한국어', en: 'Korean', style: 'Use polite 해요체. When an English name is kept, attach particles naturally (useState를, API가).' },
    { code: 'ja', label: '일본어', en: 'Japanese', style: 'Use です・ます調.' },
    { code: 'zh', label: '중국어(간체)', en: 'Simplified Chinese', style: 'Natural, concise subtitle Chinese.' },
    { code: 'es', label: '스페인어', en: 'Spanish', style: 'Natural, concise subtitle Spanish.' },
    { code: 'fr', label: '프랑스어', en: 'French', style: 'Natural, concise subtitle French.' },
    { code: 'de', label: '독일어', en: 'German', style: 'Natural, concise subtitle German.' },
    { code: 'pt', label: '포르투갈어', en: 'Portuguese', style: 'Natural, concise subtitle Portuguese.' },
    { code: 'vi', label: '베트남어', en: 'Vietnamese', style: 'Natural, concise subtitle Vietnamese.' },
  ];
  const DEFAULT = { source: 'en', target: 'ko' };
  // 목록에 없는 코드(음성 인식이 알아낸 ru 등)는 코드 자체를 이름으로 쓴다. 영어로 바꿔 보이지 않게
  const get = (code) => {
    if (code === 'auto') return AUTO;
    if (!code) return LANGS[0];
    return LANGS.find((l) => l.code === code) || { code, label: String(code).toUpperCase(), en: String(code), style: '' };
  };
  g.Langs = { LANGS, AUTO, DEFAULT, get };
})(globalThis);
