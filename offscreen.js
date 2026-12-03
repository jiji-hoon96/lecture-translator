let pipeline = null;
// async 리스너는 Promise 를 돌려줘서 다른 곳(팝업의 GET_STATE 등)의 응답을 null 로 가로챈다.
// 그래서 동기 리스너로 두고, 응답이 필요한 OFFSCREEN_START 와 OFFSCREEN_STOP 만 true 를 돌려 비동기 응답한다.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'OFFSCREEN_START') {
    start(msg).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg.type === 'OFFSCREEN_STOP') {
    // 마지막 발화의 인식과 번역을 마저 보낸 뒤 응답한다. background 는 그다음에 문서를 닫는다
    const p = pipeline;
    pipeline = null;
    Promise.resolve(p?.stop()).catch(() => {}).finally(() => sendResponse({ ok: true }));
    return true;
  }
});

async function start(msg) {
  // 같은 문서에 이전 파이프라인이 남아 있으면 먼저 멈춘다(음성 인식 연결이 둘 열리지 않게)
  pipeline?.stop();
  pipeline = null;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } },
    video: false,
  });
  pipeline = new Pipeline({
    stream, settings: msg.settings, passthrough: true,
    emit: (ev) => chrome.runtime.sendMessage({ ...ev, tabId: msg.tabId }).catch(() => {}),
  });
}
