#!/usr/bin/env python
"""离线 ASR：把一个 16k 单声道 WAV 转成带时间戳的词序列（JSON）。

用法：python asr_words.py <wav> [model] [lang]   # lang 省略=自动识别

只用来做「对时」：字幕文字仍以剧本为准，这里只提供时间信息。
用 stdlib wave + numpy 读音频，绕开 PyAV 的版本兼容问题。
用法：python asr_words.py <wav> [model]   →  stdout 输出 JSON
"""
import json
import sys
import wave


def read_wav(path: str):
    import numpy as np

    with wave.open(path, "rb") as f:
        channels = f.getnchannels()
        width = f.getsampwidth()
        rate = f.getframerate()
        frames = f.readframes(f.getnframes())
    if width != 2:
        raise ValueError(f"只支持 16-bit PCM，实际 {width * 8}-bit")
    data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    if rate != 16000:
        # 简单线性重采样，够用（ffmpeg 侧已优先输出 16k）
        ratio = 16000 / rate
        idx = np.arange(int(len(data) * ratio)) / ratio
        data = np.interp(idx, np.arange(len(data)), data).astype(np.float32)
    return data


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: asr_words.py <wav> [model]"}))
        return 2
    wav = sys.argv[1]
    model_size = sys.argv[2] if len(sys.argv) > 2 else "small"
    lang = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] not in ("", "auto") else None

    from faster_whisper import WhisperModel

    audio = read_wav(wav)
    model = WhisperModel(model_size, device="cpu", compute_type="int8")
    segments, info = model.transcribe(
        audio,
        language=lang,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 300},
        condition_on_previous_text=False,
    )

    words = []
    texts = []
    for seg in segments:
        texts.append(seg.text)
        for w in seg.words or []:
            token = (w.word or "").strip()
            if not token:
                continue
            words.append([token, round(float(w.start), 3), round(float(w.end), 3)])

    print(json.dumps({
        "words": words,
        "text": "".join(texts).strip(),
        "language": getattr(info, "language", "zh"),
        "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 3),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())