// Deepgram Nova-3 스트리밍 STT 클라이언트 (WebSocket)
// 다른 STT로 바꾸려면 같은 인터페이스(start/send/stop + onInterim/onFinal/onUtteranceEnd)만 지키면 됨.
(function (g) {
  class DeepgramSTT {
    constructor({ apiKey, keyterms = [], language = 'en', onInterim, onFinal, onUtteranceEnd, onError, onOpen }) {
      Object.assign(this, { apiKey, keyterms, language, onInterim, onFinal, onUtteranceEnd, onError, onOpen });
      this.ws = null;
      this.keepalive = null;
    }
    start() {
      const p = new URLSearchParams({
        model: 'nova-3',
        language: this.language === 'auto' ? 'multi' : this.language,
        encoding: 'linear16',
        sample_rate: '16000',
        channels: '1',
        smart_format: 'true',
        punctuate: 'true',
        interim_results: 'true',
        endpointing: '300',
        utterance_end_ms: '1200',
        vad_events: 'true',
      });
      // 용어집의 영어 키를 keyterm으로 넘겨 기술 용어 인식률을 끌어올림 (nova-3 전용)
      // keyterm 은 영어 용어집이라 강의가 영어일 때만 넘긴다
      if (this.language === 'en') this.keyterms.slice(0, 100).forEach((k) => p.append('keyterm', k));
      this.ws = new WebSocket('wss://api.deepgram.com/v1/listen?' + p.toString(), ['token', this.apiKey]);
      this.ws.binaryType = 'arraybuffer';
      this.ws.onopen = () => {
        this.keepalive = setInterval(() => this.ws?.readyState === 1 && this.ws.send(JSON.stringify({ type: 'KeepAlive' })), 8000);
        this.onOpen && this.onOpen();
      };
      this.ws.onmessage = (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'Results') {
          const alt = msg.channel?.alternatives?.[0];
          const text = (alt?.transcript || '').trim();
          if (!text) return;
          if (msg.is_final) this.onFinal && this.onFinal(text, !!msg.speech_final, alt?.languages?.[0] || (this.language === 'auto' ? null : this.language));
          else this.onInterim && this.onInterim(text);
        } else if (msg.type === 'UtteranceEnd') {
          this.onUtteranceEnd && this.onUtteranceEnd();
        } else if (msg.type === 'Error') {
          this.onError && this.onError(msg.description || 'Deepgram error');
        }
      };
      this.ws.onerror = () => { if (!this.stopping) this.onError && this.onError('음성 인식 서비스(Deepgram)에 연결하지 못했습니다. 설정의 API 키를 확인한 뒤 자막을 다시 시작하세요.', true); };
      this.ws.onclose = (e) => { if (!this.stopping && e.code !== 1000) this.onError && this.onError(`음성 인식 서비스(Deepgram)와 연결이 끊겼습니다 (${e.code}). 자막을 다시 시작하세요.`, true); };
    }
    send(buf) { if (this.ws?.readyState === 1) this.ws.send(buf); }
    stop() {
      this.stopping = true;
      clearInterval(this.keepalive);
      // 연결 중(readyState 0)이어도 닫는다. 그냥 두면 나중에 열리면서 「듣는 중」이 다시 뜨고 keepalive 가 남는다
      if (this.ws?.readyState === 1) { this.ws.send(JSON.stringify({ type: 'CloseStream' })); this.ws.close(1000); }
      else this.ws?.close();
      this.ws = null;
    }
  }
  g.DeepgramSTT = DeepgramSTT;
})(globalThis);
