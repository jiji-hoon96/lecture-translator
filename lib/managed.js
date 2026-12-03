// 팀 배포본은 zip 에 managed.json 을 넣어 번역 API 설정을 고정한다.
// managed.json 은 키가 들어 있어 레포에 올리지 않는다(.gitignore). scripts/build-zip.sh 가 zip 에만 넣는다.
// 파일이 없으면(레포를 그대로 로드한 경우) null 을 돌려주고, 설정 화면에서 입력한 값을 쓴다.
(function (g) {
  const FIELDS = ['llmProvider', 'llmBaseUrl', 'llmKey', 'llmModel'];
  let loading = null;
  g.Managed = {
    FIELDS,
    load() {
      loading ??= fetch(chrome.runtime.getURL('managed.json'))
        .then((r) => (r.ok ? r.json() : null))
        .then((m) => (m ? Object.fromEntries(FIELDS.filter((f) => m[f]).map((f) => [f, m[f]])) : null))
        .catch(() => null);
      return loading;
    },
  };
})(globalThis);
