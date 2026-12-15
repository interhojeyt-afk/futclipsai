#!/usr/bin/env python3
"""Transcreve narração de vídeo com Faster-Whisper e imprime JSON no stdout."""

import json
import os
import sys
import logging


def main() -> int:
    if len(sys.argv) != 2:
        print("Uso: python transcribe.py caminho_do_video", file=sys.stderr)
        return 2

    media_path = sys.argv[1]
    if not os.path.isfile(media_path):
        print("Arquivo de vídeo não encontrado.", file=sys.stderr)
        return 2

    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        print(f"Não foi possível importar faster-whisper: {exc}", file=sys.stderr)
        return 3

    logging.getLogger("faster_whisper").setLevel(logging.ERROR)

    model_name = os.environ.get("FUTCLIPS_WHISPER_MODEL", "small")
    cpu_threads = int(os.environ.get("FUTCLIPS_WHISPER_CPU_THREADS", "2"))
    cpu_threads = max(1, min(cpu_threads, 4))

    try:
        model = WhisperModel(
            model_name,
            device="cpu",
            compute_type="int8",
            cpu_threads=cpu_threads,
            num_workers=1,
        )

        segments_iter, info = model.transcribe(
            media_path,
            language="pt",
            task="transcribe",
            beam_size=5,
            word_timestamps=True,
            vad_filter=True,
            condition_on_previous_text=False,
            initial_prompt=(
                "Narração esportiva de futebol em português brasileiro. "
                "Vocabulário: gol, golaço, pênalti, escanteio, impedimento, "
                "defesa, goleiro, finalização, drible, falta e cartão."
            ),
        )

        output_segments = []
        for segment in segments_iter:
            words = []
            for word in (segment.words or []):
                if word.start is None or word.end is None:
                    continue
                words.append({
                    "start": round(float(word.start), 3),
                    "end": round(float(word.end), 3),
                    "word": str(word.word),
                })

            output_segments.append({
                "start": round(float(segment.start), 3),
                "end": round(float(segment.end), 3),
                "text": str(segment.text).strip(),
                "words": words,
            })

        result = {
            "language": getattr(info, "language", None),
            "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 4),
            "segments": output_segments,
        }
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception as exc:
        print(f"Erro durante a transcrição Faster-Whisper: {exc}", file=sys.stderr)
        return 4


if __name__ == "__main__":
    raise SystemExit(main())
