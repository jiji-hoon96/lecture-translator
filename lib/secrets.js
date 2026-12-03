// 번역 API 키와 Deepgram 키를 확장 출처의 IndexedDB 에 둔다.
// chrome.storage.local 은 웹 페이지에 들어간 콘텐츠 스크립트도 읽을 수 있어서 키를 거기 두지 않는다.
// IndexedDB 는 출처마다 따로라서, 페이지 출처에서 도는 콘텐츠 스크립트는 여기 닿지 못한다.
// 서비스 워커와 설정 화면만 이 파일을 불러온다.
(function (g) {
  const KEYS = ['llmKey', 'deepgramKey'];
  let opening = null;
  function db() {
    opening ??= new Promise((resolve, reject) => {
      const r = indexedDB.open('lt-secrets', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => { opening = null; reject(r.error); };
    });
    return opening;
  }
  async function run(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction('kv', mode);
      const out = fn(t.objectStore('kv'));
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  g.Secrets = {
    KEYS,
    // { llmKey, deepgramKey } 중 저장된 것만 돌려준다
    async get() {
      const out = {};
      await run('readonly', (s) => {
        for (const k of KEYS) { const r = s.get(k); r.onsuccess = () => { if (r.result) out[k] = r.result; }; }
      });
      return out;
    },
    // 넘긴 키만 바꾼다. 빈 값이면 지운다
    async set(values) {
      await run('readwrite', (s) => {
        for (const k of KEYS) if (k in values) { if (values[k]) s.put(values[k], k); else s.delete(k); }
      });
    },
    // 예전 버전이 storage.local 에 둔 키를 옮기고 지운다. 이미 옮긴 키가 있으면 그쪽이 이긴다
    async migrate() {
      const old = await chrome.storage.local.get(KEYS);
      const found = KEYS.filter((k) => old[k]);
      if (found.length) {
        const cur = await this.get();
        await this.set(Object.fromEntries(found.filter((k) => !cur[k]).map((k) => [k, old[k]])));
      }
      if (Object.keys(old).length) await chrome.storage.local.remove(KEYS);
    },
  };
})(globalThis);
