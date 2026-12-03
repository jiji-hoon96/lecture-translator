// 오디오 → STT → 번역 → 자막 이벤트. offscreen(tabCapture)과 content(getDisplayMedia 폴백) 모두 이 클래스를 사용.
(function (g) {
  class Pipeline {
    constructor({ stream, settings, passthrough, emit, audioContext }) {
      // 모든 메시지에 실행 id(run)를 붙인다. 페이지는 이 값으로 지금 실행의 자막과 이전 실행의 늦은 번역을 가른다
      this.run = settings.run || null;
      const send = emit;
      this.emit = (ev) => send({ ...ev, run: this.run });
      emit = this.emit;
      this.settings = settings;
      this.seq = 0;
      this.pending = []; // speech_final 전까지 모인 final 조각
      this.flushTimer = null;
      this.sessionStart = Date.now(); // 자막 타임코드(SRT)의 기준 시각
      this.uttStart = null; // 현재 발화의 첫 조각이 들어온 시각

      const glossary = settings.glossary || {};
      this.translator = new g.Translator({
        provider: settings.llmProvider, baseUrl: settings.llmBaseUrl, apiKey: settings.llmKey,
        model: settings.llmModel, glossary, topic: settings.topic, contextSize: settings.contextSize || 4,
        termStyle: settings.termStyle,
        sourceLang: settings.sourceLang || 'en', targetLang: settings.targetLang || 'ko',
      });
      const sttOpts = {
        keyterms: keyterms(glossary),
        language: settings.sourceLang || 'en',
        onOpen: () => emit({ type: 'STATUS', status: 'listening' }),
        onInterim: (t) => { this.markStart(); emit({ type: 'CAPTION', kind: 'interim', en: [...this.pending, t].join(' ') }); },
        onFinal: (t, speechFinal, lang) => { this.markStart(); if (lang) this.lang = lang; this.pending.push(t); if (speechFinal) this.flush(); else this.armFlush(); },
        onUtteranceEnd: () => this.flush(),
        // fatal: 음성 인식 서버에 닿지 못하거나 연결이 끊겨 더 이어 갈 수 없다. 받는 쪽이 실행을 정리한다
        onError: (m, fatal = false) => { if (fatal) this.dead = true; emit({ type: 'STATUS', status: 'error', message: m, fatal }); },
      };
      this.stt = settings.sttProvider === 'deepgram'
        ? new g.DeepgramSTT({ apiKey: settings.deepgramKey, ...sttOpts })
        : new g.LocalWhisperSTT({ url: settings.localSttUrl || 'ws://localhost:8765', ...sttOpts });
      this.stt.start();
      this.audio = new g.AudioCapture(stream, {
        passthrough, ctx: audioContext, onChunk: (b) => this.stt.send(b),
        onError: (m) => emit({ type: 'STATUS', status: 'error', message: m }),
      });
    }
    markStart() { if (this.uttStart == null) this.uttStart = Date.now(); }
    armFlush() { clearTimeout(this.flushTimer); this.flushTimer = setTimeout(() => this.flush(), 2500); }
    flush() {
      clearTimeout(this.flushTimer);
      // 빈 인식 결과로 끝난 발화도 시작 시각은 비운다. 남겨 두면 영상을 멈춘 시간까지 다음 문장 길이에 들어간다
      if (!this.pending.length) { this.uttStart = null; return; }
      const en = this.pending.join(' ');
      this.pending = [];
      const id = ++this.seq;
      // 발화 구간(세션 시작 기준 ms). STT 지연만큼 실제 발화보다 조금 늦게 찍힌다.
      const t1 = Date.now() - this.sessionStart;
      const t0 = Math.min((this.uttStart ?? Date.now()) - this.sessionStart, t1);
      this.uttStart = null;
      this.emit({ type: 'CAPTION', kind: 'final', id, en, ko: '', t0, t1, lang: this.lang || null });
      this.translator.translate(en)
        .then((ko) => this.emit({ type: 'CAPTION', kind: 'translated', id, en, ko, t0, t1 }))
        .catch((e) => {
          // 행이 '번역 중' 으로 영원히 남지 않게 실패도 알린다
          this.emit({ type: 'CAPTION', kind: 'translated', id, en, ko: '', t0, t1, failed: true });
          this.emit({ type: 'STATUS', status: 'error', message: String(e.message || e) });
        });
    }
    // 소리 받기를 멈추고, 음성 인식이 마지막 발화를 돌려줄 때까지 잠깐 기다린 뒤, 남은 번역이 끝나면 끝난다(최대 8초)
    async stop() {
      clearTimeout(this.flushTimer);
      this.audio.stop();
      await Promise.resolve(this.stt.stop()).catch(() => {});
      this.flush();
      await Promise.race([this.translator.queue.catch(() => {}), new Promise((r) => setTimeout(r, 8000))]);
    }
  }
  // 음성 인식에 넘길 용어. 길게 넘기면 Whisper 가 앞부분을 잘라 버리므로, 영어 그대로 쓰는 이름 위주로 짧게 고른다
  function keyterms(glossary) {
    const keep = Object.entries(glossary).filter(([k, v]) => !k.startsWith('_') && typeof v === 'string' && !/[\uac00-\ud7a3]/.test(v)).map(([k, v]) => v || k);
    return keep.slice(0, 60);
  }
  g.Pipeline = Pipeline;
})(globalThis);
