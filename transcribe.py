#!/usr/bin/env python3
"""Transcreve toda a fala de um vídeo com Faster-Whisper e imprime JSON."""

import json
import logging
import os
import sys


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
            best_of=5,
            word_timestamps=True,
            # Desativado para não descartar falas mais baixas ou pausadas.
            vad_filter=False,
            condition_on_previous_text=True,
            initial_prompt=(
                "Português brasileiro falado em conversa, comentário, entrevista ou opinião. "
                "Preserve nomes próprios, gírias, marcas, patrocinadores e expressões coloquiais. "
                "O áudio pode conter publicidade seguida do assunto principal."
            ),
        )

        output_segments = []
        for segment in segments_iter:
            text = str(segment.text or "").strip()
            if not text:
                continue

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
                "text": text,
                "words": words,
            })

        result = {
            "language": getattr(info, "language", None),
            "language_probability": round(
                float(getattr(info, "language_probability", 0.0) or 0.0), 4
            ),
            "segments": output_segments,
            "segment_count": len(output_segments),
            "transcript_start": output_segments[0]["start"] if output_segments else None,
            "transcript_end": output_segments[-1]["end"] if output_segments else None,
        }
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
        return 0

    except Exception as exc:
        print(f"Erro durante a transcrição Faster-Whisper: {exc}", file=sys.stderr)
        return 4


if __name__ == "__main__":
    raise SystemExit(main())
