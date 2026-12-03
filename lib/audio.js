// 오디오 스트림 → 16kHz PCM16 청크. offscreen / content 양쪽에서 공용.
// AudioWorklet 을 쓰고, 페이지 CSP 때문에 워크릿 모듈을 못 불러오면(폴백 캡처) ScriptProcessorNode 로 돌아간다.
(function (g) {
  const MAX_RECOVERIES = 3; // 1분 안에 이보다 많이 깨지면 복구를 멈추고 사용자에게 알린다

  class AudioCapture {
    constructor(stream, { targetRate = 16000, passthrough = true, onChunk, onError, ctx }) {
      Object.assign(this, { stream, targetRate, passthrough, onChunk, onError });
      this.stopped = false;
      this.recoveries = [];
      // 사용자 클릭 없이 만든 AudioContext는 suspended 로 시작해 오디오 처리가 돌지 않는다.
      // 폴백 경로는 클릭 직후 만든 컨텍스트를 넘겨받는다.
      this.setup(ctx || new AudioContext());
    }

    setup(ctx) {
      this.ctx = ctx;
      // 출력 장치가 바뀌거나(이어폰 연결·해제) 잠자기에서 깨면 렌더러가 깨지면서 error 이벤트가 온다.
      // 그대로 두면 소리 처리가 조용히 멈춰 자막이 끊기므로 컨텍스트를 새로 만든다
      ctx.onerror = () => this.recover();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      this.source = ctx.createMediaStreamSource(this.stream);
      this.ratio = ctx.sampleRate / this.targetRate;
      // tabCapture는 탭 소리를 가로채므로 원음을 다시 재생해 줌
      if (this.passthrough) this.source.connect(ctx.destination);
      this.ready = this.connectWorklet(ctx).catch(() => this.connectScriptProcessor(ctx));
    }

    async connectWorklet(ctx) {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('worklet/pcm-capture.js'));
      if (this.stopped || ctx !== this.ctx) return;
      this.node = new AudioWorkletNode(ctx, 'pcm-capture');
      this.node.port.onmessage = (e) => this.emit(e.data);
      this.source.connect(this.node);
    }

    connectScriptProcessor(ctx) {
      if (this.stopped || ctx !== this.ctx) return;
      this.node = ctx.createScriptProcessor(4096, 1, 1);
      this.node.onaudioprocess = (e) => this.emit(e.inputBuffer.getChannelData(0));
      this.source.connect(this.node);
      this.node.connect(ctx.destination); // 프로세서가 돌아가려면 연결 필요
    }

    recover() {
      if (this.stopped) return;
      const now = Date.now();
      this.recoveries = this.recoveries.filter((t) => now - t < 60000);
      this.recoveries.push(now);
      console.warn('[LT] AudioContext 오류, 다시 만든다', this.recoveries.length);
      this.teardown();
      const live = this.stream.getAudioTracks().some((t) => t.readyState === 'live');
      if (!live || this.recoveries.length > MAX_RECOVERIES) {
        this.stopped = true;
        this.onError?.('오디오 장치 오류로 자막이 멈췄습니다. 자막을 다시 시작해 주세요.');
        return;
      }
      this.setup(new AudioContext());
    }

    teardown() {
      try { this.node?.disconnect(); this.source?.disconnect(); } catch {}
      this.node = null;
      this.ctx.onerror = null;
      this.ctx.close().catch(() => {});
    }

    emit(input) {
      const out = new Int16Array(Math.floor(input.length / this.ratio));
      for (let i = 0; i < out.length; i++) {
        const s = Math.max(-1, Math.min(1, input[Math.floor(i * this.ratio)]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.onChunk && this.onChunk(out.buffer);
    }

    stop() {
      if (!this.stopped) this.teardown();
      this.stopped = true;
      this.stream.getTracks().forEach((t) => t.stop());
    }
  }
  g.AudioCapture = AudioCapture;
})(globalThis);
