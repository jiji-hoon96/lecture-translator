"""
로컬 STT 서버 (Mac Apple Silicon 전용, mlx-whisper 사용)

확장 → ws://localhost:8765 로 16kHz PCM16 오디오를 흘려보내면
간단한 VAD로 발화 단위를 끊어 Whisper로 받아 적고, 아래 JSON을 돌려줍니다.
  {"type":"interim","text":"..."}       말하는 도중 임시 결과
  {"type":"final","text":"..."}         발화 끝난 뒤 확정 결과
  {"type":"ready"} / {"type":"error","message":"..."}
연결 직후 확장이 보내는 {"type":"config","keyterms":[...]} 로 용어를 받아 initial_prompt 로 사용합니다.
"""
import asyncio, json, time, argparse, sys
from http import HTTPStatus
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import websockets

try:
    import mlx_whisper
except ImportError:
    sys.exit("mlx-whisper가 없습니다: pip install mlx-whisper")

SR = 16000
ap = argparse.ArgumentParser()
ap.add_argument("--model", default="mlx-community/whisper-large-v3-turbo")
ap.add_argument("--port", type=int, default=8765)
ap.add_argument("--silence-ms", type=int, default=450, help="이만큼 조용하면 발화 종료 (줄이면 자막이 빨리 뜨지만 문장이 잘게 끊김)")
ap.add_argument("--max-utt-s", type=float, default=10, help="발화 최대 길이(초), 넘으면 강제 확정")
ap.add_argument("--soft-utt-s", type=float, default=5, help="발화가 이보다 길어지면 짧은 숨(--soft-silence-ms)에서도 끊음")
ap.add_argument("--soft-silence-ms", type=int, default=200, help="--soft-utt-s 를 넘긴 발화를 끊는 짧은 무음 길이")
ap.add_argument("--interim-s", type=float, default=2.0, help="임시 결과 갱신 주기(초)")
ap.add_argument("--threshold", type=float, default=0.012, help="RMS 음성 판정 임계값 (조용한 강의면 낮추기)")
args = ap.parse_args()

# MLX(Metal)는 같은 모델을 여러 스레드에서 동시에 돌리면 프로세스가 abort 된다.
# 임시 결과 작업을 cancel 해도 스레드 안의 연산은 계속 돌기 때문에, 모든 추론을 이 스레드 하나로 줄 세운다.
WHISPER = ThreadPoolExecutor(max_workers=1)

print(f"모델 로드 중: {args.model} (처음엔 다운로드로 1~2분 걸림)")
WHISPER.submit(mlx_whisper.transcribe, np.zeros(SR, dtype=np.float32), path_or_hf_repo=args.model).result()  # 워밍업
print(f"준비 완료 → ws://localhost:{args.port}")


def transcribe(audio: np.ndarray, prompt: str, lang: str = "en"):
    # lang 이 auto 면 Whisper 가 언어를 알아낸다. 영어 용어집 프롬프트는 감지를 영어 쪽으로 끌고 가므로 그때는 쓰지 않는다
    auto = lang == "auto"
    r = mlx_whisper.transcribe(
        audio, path_or_hf_repo=args.model, language=None if auto else lang, temperature=0.0,
        condition_on_previous_text=False, initial_prompt=None if auto else (prompt or None),
        no_speech_threshold=0.5, compression_ratio_threshold=2.2,
    )
    segs = [s for s in r.get("segments", []) if s.get("no_speech_prob", 0) < 0.6]
    return " ".join(s["text"].strip() for s in segs).strip(), r.get("language") or (None if auto else lang)


async def handle(ws):
    loop = asyncio.get_running_loop()
    prompt = ""
    lang = "en"              # 확장이 config 로 보내는 강의 언어
    buf = []                 # 현재 발화의 float32 조각들
    speaking = False
    last_voice = 0.0
    utt_start = 0.0
    last_interim = 0.0
    interim_task = None
    # 시각은 받은 소리의 길이(샘플 수)로 잰다. 추론하는 동안 밀린 조각이 한꺼번에 들어와도 그 사이의 쉼을 놓치지 않게
    clock = 0.0
    await ws.send(json.dumps({"type": "ready"}))

    async def run_interim():
        audio = np.concatenate(buf) if buf else None
        if audio is None or len(audio) < SR * 0.6:
            return
        text, _ = await loop.run_in_executor(WHISPER, transcribe, audio, prompt, lang)
        if text:
            await ws.send(json.dumps({"type": "interim", "text": text}))

    async def finalize():
        nonlocal buf, speaking
        audio = np.concatenate(buf) if buf else None
        buf = []; speaking = False
        if audio is None or len(audio) < SR * 0.4:
            return
        text, detected = await loop.run_in_executor(WHISPER, transcribe, audio, prompt, lang)
        if text:
            await ws.send(json.dumps({"type": "final", "text": text, "lang": detected}))

    try:
        async for msg in ws:
            if isinstance(msg, str):
                try:
                    d = json.loads(msg)
                except Exception:
                    continue
                if d.get("type") == "config":
                    # Whisper initial_prompt: 용어를 자연스럽게 나열하면 해당 철자로 인식할 확률이 올라감
                    prompt = ", ".join(d.get("keyterms", [])[:80])
                    lang = d.get("language") or "en"
                elif d.get("type") == "flush":
                    await finalize()
                    # 확장은 이 응답을 받고 연결을 닫는다(마지막 발화를 버리지 않게)
                    await ws.send(json.dumps({"type": "flushed"}))
                continue

            pcm = np.frombuffer(msg, dtype=np.int16).astype(np.float32) / 32768.0
            clock += len(pcm) / SR
            now = clock
            rms = float(np.sqrt(np.mean(pcm * pcm))) if len(pcm) else 0.0
            voiced = rms > args.threshold

            if voiced:
                if not speaking:
                    speaking = True; utt_start = now; last_interim = now
                last_voice = now
            if speaking:
                buf.append(pcm)
                silence = (now - last_voice) * 1000
                length = now - utt_start
                # 쉬지 않고 이어 말하는 강의는 긴 무음이 잘 안 나온다. 길어진 발화는 짧은 숨에서 끊어 자막이 밀리지 않게 한다
                if (silence >= args.silence_ms
                        or (length >= args.soft_utt_s and silence >= args.soft_silence_ms)
                        or length >= args.max_utt_s):
                    if interim_task and not interim_task.done():
                        interim_task.cancel()
                    await finalize()
                elif now - last_interim >= args.interim_s and (interim_task is None or interim_task.done()):
                    last_interim = now
                    interim_task = asyncio.create_task(run_interim())
    except websockets.ConnectionClosed:
        pass
    except Exception as e:
        try:
            await ws.send(json.dumps({"type": "error", "message": str(e)}))
        except Exception:
            pass


# 확장이 자막을 시작하기 전에 서버가 떠 있는지 HTTP 로 확인한다(GET /health).
# WebSocket 으로 확인하면 서버가 꺼져 있을 때 브라우저가 확장 오류 목록에 실패를 남기기 때문이다.
# websockets 13 이하(legacy)는 (path, headers), 14 이상은 (connection, request) 로 부른다
def health(*a):
    if isinstance(a[0], str):
        return (HTTPStatus.OK, [("Content-Type", "text/plain")], b"ok\n") if a[0] == "/health" else None
    connection, request = a
    if request.path == "/health":
        return connection.respond(HTTPStatus.OK, "ok\n")
    return None


async def main():
    async with websockets.serve(handle, "localhost", args.port, max_size=2 ** 20, process_request=health):
        await asyncio.Future()

asyncio.run(main())
