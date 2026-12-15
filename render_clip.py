#!/usr/bin/env python3
"""Renderiza cortes verticais BOTTOM do FUTCLIPS AI com FFmpeg."""

import json
import os
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

WIDTH = 1080
HEIGHT = 1920
PANEL_HEIGHT = 960
VIDEO_SIZE = 960
CARD_WIDTH = 960
CARD_HEIGHT = 190


def load_font(size: int) -> ImageFont.FreeTypeFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            return ImageFont.truetype(candidate, size=size)
    return ImageFont.load_default()


def measure_text(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont) -> int:
    box = draw.textbbox((0, 0), text, font=font, stroke_width=0)
    return box[2] - box[0]


def wrap_title_to_fit(draw, title: str, font, max_width: int):
    words = title.split()
    lines = []
    current = ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if current and measure_text(draw, candidate, font) > max_width:
            lines.append(current)
            current = word
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def make_title_card(title: str, output_path: Path) -> None:
    # Cartão branco grande, com sombra discreta, centralizado sobre a divisão.
    padding = 16
    image = Image.new("RGBA", (CARD_WIDTH + padding * 2, CARD_HEIGHT + padding * 2), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    draw.rounded_rectangle(
        (padding, padding + 10, padding + CARD_WIDTH, padding + CARD_HEIGHT + 10),
        radius=44,
        fill=(0, 0, 0, 95),
    )
    draw.rounded_rectangle(
        (padding, padding, padding + CARD_WIDTH, padding + CARD_HEIGHT),
        radius=44,
        fill=(255, 255, 255, 255),
        outline=(238, 238, 238, 255),
        width=2,
    )

    clean_title = " ".join(str(title or "FUTEBOL EM DESTAQUE").replace("\n", " ").split()).strip()
    clean_title = clean_title[:100]
    max_text_width = CARD_WIDTH - 100

    chosen_font = load_font(76)
    lines = wrap_title_to_fit(draw, clean_title, chosen_font, max_text_width)
    for font_size in range(76, 43, -2):
        trial_font = load_font(font_size)
        trial_lines = wrap_title_to_fit(draw, clean_title, trial_font, max_text_width)
        if len(trial_lines) <= 2:
            chosen_font = trial_font
            lines = trial_lines
            break
        chosen_font = trial_font
        lines = trial_lines

    if len(lines) > 2:
        # Mantém o título legível em até duas linhas, sem ultrapassar o cartão.
        lines = [lines[0], " ".join(lines[1:])]
        while measure_text(draw, lines[1], chosen_font) > max_text_width and len(lines[1]) > 8:
            lines[1] = lines[1][:-2].rstrip() + "…"

    metrics = [draw.textbbox((0, 0), line, font=chosen_font) for line in lines[:2]]
    heights = [box[3] - box[1] for box in metrics]
    gap = 4
    total_height = sum(heights) + max(0, len(heights) - 1) * gap
    y = padding + (CARD_HEIGHT - total_height) / 2 - 2

    for line, box, line_height in zip(lines[:2], metrics, heights):
        line_width = box[2] - box[0]
        x = padding + (CARD_WIDTH - line_width) / 2
        draw.text((x, y - box[1]), line, font=chosen_font, fill=(13, 13, 13, 255))
        y += line_height + gap

    image.save(output_path, format="PNG", optimize=True)


def ass_timestamp(seconds: float) -> str:
    total_cs = max(0, int(round(seconds * 100)))
    hours, remain = divmod(total_cs, 360000)
    minutes, remain = divmod(remain, 6000)
    secs, centiseconds = divmod(remain, 100)
    return f"{hours}:{minutes:02}:{secs:02}.{centiseconds:02}"


def safe_ass_text(text: str) -> str:
    # Remove delimitadores de controle ASS que poderiam quebrar a legenda.
    return str(text or "").replace("\\", "").replace("{", "(").replace("}", ")").replace("\n", " ").strip()


def wrap_caption(text: str, max_chars: int = 24) -> str:
    clean = safe_ass_text(" ".join(str(text).split()))
    lines = textwrap.wrap(clean, width=max_chars, break_long_words=False, break_on_hyphens=False)
    if len(lines) > 2:
        lines = [lines[0], " ".join(lines[1:])]
        if len(lines[1]) > max_chars + 5:
            lines[1] = lines[1][:max_chars + 4].rstrip() + "…"
    return r"\N".join(lines[:2])


def create_ass(segments, clip_start: float, clip_end: float, output_path: Path) -> None:
    words = []
    fallback_segments = []

    for segment in segments if isinstance(segments, list) else []:
        seg_start = float(segment.get("start", 0) or 0)
        seg_end = float(segment.get("end", 0) or 0)
        if seg_end <= clip_start or seg_start >= clip_end:
            continue

        valid_words = []
        for item in segment.get("words") or []:
            try:
                start = float(item.get("start"))
                end = float(item.get("end"))
                word = safe_ass_text(item.get("word", ""))
            except (TypeError, ValueError):
                continue
            if word and end > clip_start and start < clip_end and end > start:
                valid_words.append({
                    "start": max(start, clip_start),
                    "end": min(end, clip_end),
                    "word": word,
                })

        if valid_words:
            words.extend(valid_words)
        else:
            text = safe_ass_text(segment.get("text", ""))
            if text:
                fallback_segments.append({
                    "start": max(seg_start, clip_start),
                    "end": min(seg_end, clip_end),
                    "text": text,
                })

    groups = []
    current = []
    for word in words:
        if current:
            elapsed = word["end"] - current[0]["start"]
            combined = " ".join(item["word"] for item in current + [word])
            if len(current) >= 4 or elapsed > 1.8 or len(combined) > 27:
                groups.append(current)
                current = []
        current.append(word)
    if current:
        groups.append(current)

    entries = []
    for group in groups:
        start = max(0, group[0]["start"] - clip_start)
        end = max(start + 0.12, group[-1]["end"] - clip_start)
        entries.append((start, end, wrap_caption(" ".join(item["word"] for item in group))))

    if not entries:
        for item in fallback_segments:
            start = max(0, item["start"] - clip_start)
            end = max(start + 0.3, item["end"] - clip_start)
            entries.append((start, end, wrap_caption(item["text"])))

    lines = [
        "[Script Info]",
        "ScriptType: v4.00+",
        "PlayResX: 1080",
        "PlayResY: 960",
        "ScaledBorderAndShadow: yes",
        "WrapStyle: 2",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        # Legendas maiores e mais fortes para leitura em tela de celular.
        "Style: Default,DejaVu Sans,50,&H00FFFFFF,&H000000FF,&H00070707,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,42,42,64,1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    for start, end, caption in sorted(entries):
        # Mantém a legenda na parte inferior do vídeo quadrado, acima do cartão de título.
        lines.append(
            f"Dialogue: 0,{ass_timestamp(start)},{ass_timestamp(end)},Default,,0,0,0,,{{\\an2\\pos(540,805)}}{caption}"
        )

    output_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    if len(sys.argv) != 8:
        print("Uso: render_clip.py video cta saida inicio fim titulo transcricao.json", file=sys.stderr)
        return 2

    video_path = Path(sys.argv[1])
    cta_path = Path(sys.argv[2])
    output_path = Path(sys.argv[3])
    clip_start = float(sys.argv[4])
    clip_end = float(sys.argv[5])
    title = sys.argv[6]
    transcript_path = Path(sys.argv[7])

    if not video_path.is_file() or not cta_path.is_file() or not transcript_path.is_file():
        print("Vídeo, arte CTA ou transcrição não encontrado.", file=sys.stderr)
        return 2

    duration = clip_end - clip_start
    if duration < 30 or duration > 60:
        print("O corte precisa ter entre 30 e 60 segundos.", file=sys.stderr)
        return 2

    try:
        transcript = json.loads(transcript_path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"Não foi possível ler a transcrição: {exc}", file=sys.stderr)
        return 2

    output_path.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="futclips-render-") as temp:
        temp_dir = Path(temp)
        card_path = temp_dir / "title-card.png"
        ass_path = temp_dir / "captions.ass"
        make_title_card(title, card_path)
        create_ass(transcript, clip_start, clip_end, ass_path)

        ass_name = str(ass_path).replace("\\", "/").replace(":", "\\:").replace("'", "\\'")

        filter_graph = (
            # O fundo desfocado preenche a metade superior; o vídeo em primeiro plano
            # é recortado em 1:1, centralizado e ocupa praticamente toda essa metade.
            "[0:v]split=2[bgsrc][fgsrc];"
            "[bgsrc]scale=1080:960:force_original_aspect_ratio=increase,"
            "crop=1080:960,boxblur=28:5,eq=brightness=-0.10:saturation=0.82[bg];"
            "[fgsrc]scale=960:960:force_original_aspect_ratio=increase,"
            "crop=960:960,setsar=1[video_square];"
            "[bg][video_square]overlay=(W-w)/2:0:shortest=1,setsar=1[base];"
            f"[base]subtitles=filename='{ass_name}'[top];"
            # A imagem CTA preenche a metade inferior sem barras ou margens.
            "[1:v]scale=1080:960:force_original_aspect_ratio=increase,"
            "crop=1080:960,setsar=1[bottom];"
            "[top][bottom]vstack=inputs=2[stack];"
            "[2:v]format=rgba[card];"
            # O cartão cruza discretamente a divisão entre o vídeo e o CTA.
            "[stack][card]overlay=(W-w)/2:850:format=auto,format=yuv420p[vout]"
        )

        command = [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-ss", str(clip_start), "-i", str(video_path),
            "-i", str(cta_path),
            "-loop", "1", "-framerate", "30", "-i", str(card_path),
            "-filter_complex", filter_graph,
            "-map", "[vout]", "-map", "0:a?",
            "-t", str(duration),
            "-r", "30", "-c:v", "libx264", "-preset", "veryfast",
            "-crf", "21", "-maxrate", "7M", "-bufsize", "14M",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
            "-movflags", "+faststart", "-shortest", str(output_path),
        ]

        try:
            completed = subprocess.run(command, capture_output=True, text=True, timeout=600)
        except subprocess.TimeoutExpired:
            print("A renderização ultrapassou 10 minutos.", file=sys.stderr)
            return 5

        if completed.returncode != 0:
            print((completed.stderr or "Erro desconhecido no FFmpeg")[-5000:], file=sys.stderr)
            return completed.returncode or 1

    if not output_path.is_file() or output_path.stat().st_size == 0:
        print("O FFmpeg não gerou o arquivo MP4.", file=sys.stderr)
        return 6

    print(json.dumps({"output": str(output_path), "size_bytes": output_path.stat().st_size}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
