// 로컬 Whisper 서버(server/stt_server.py) 클라이언트. DeepgramSTT와 같은 인터페이스.
(function (g) {
  class LocalWhisperSTT {
    constructor({ url = 'ws://localhost:8765', keyterms = [], language = 'en', onInterim, onFinal, onUtteranceEnd, onError, onOpen }) {
      Object.assign(this, { url, keyterms, language, onInterim, onFinal, onUtteranceEnd, onError, onOpen });
      this.ws = null;
    }
    start() {
      this.ws = new WebSocket(this.url);
      this.ws.binaryType = 'arraybuffer';
      this.ws.onopen = () => { this.opened = true; this.ws.send(JSON.stringify({ type: 'config', keyterms: this.keyterms, language: this.language })); };
      this.ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'ready') this.onOpen && this.onOpen();
        else if (m.type === 'interim') this.onInterim && this.onInterim(m.text);
        else if (m.type === 'final') this.onFinal && this.onFinal(m.text, true, m.lang);
        else if (m.type === 'flushed') this.flushed?.();
        else if (m.type === 'error') this.onError && this.onError(m.message);
      };
      this.ws.onerror = () => {
        if (this.stopping || this.opened) return; // 연결된 뒤의 끊김은 onclose 가 알린다
        this.onError && this.onError('받아쓰기 프로그램(로컬 음성 인식 서버)에 연결하지 못했습니다. 서버를 켠 뒤(방법은 GitHub 의 lecture-translator README) 자막을 다시 시작하세요.', true);
      };
      this.ws.onclose = (e) => {
        if (this.stopping || !this.opened || e.code === 1000) return;
        this.onError && this.onError('받아쓰기 프로그램(로컬 음성 인식 서버)과 연결이 끊겼습니다. 서버가 아직 켜져 있는지 확인한 뒤 자막을 다시 시작하세요.', true);
      };
    }
    send(buf) { if (this.ws?.readyState === 1) this.ws.send(buf); }
    // 서버에 남은 소리를 마저 받아쓰게 하고, 마지막 결과가 오거나 1.5초가 지나면 연결을 닫는다
    stop() {
      this.stopping = true;
      const ws = this.ws;
      if (ws?.readyState !== 1) { ws?.close(); return; }
      return new Promise((resolve) => {
        const done = () => { clearTimeout(t); this.flushed = null; try { ws.close(1000); } catch {} resolve(); };
        const t = setTimeout(done, 1500);
        this.flushed = done;
        ws.send(JSON.stringify({ type: 'flush' }));
      });
    }
  }
  g.LocalWhisperSTT = LocalWhisperSTT;
})(globalThis);
