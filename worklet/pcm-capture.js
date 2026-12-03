// AudioWorklet 프로세서: 128프레임 블록을 모아 약 4096프레임마다 메인 스레드로 보낸다.
// 16kHz PCM16 변환은 메인 스레드(lib/audio.js)에서 한다.
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096);
    this.len = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      this.buf.set(ch, this.len);
      this.len += ch.length;
      if (this.len + 128 > this.buf.length) {
        this.port.postMessage(this.buf.slice(0, this.len));
        this.len = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);
