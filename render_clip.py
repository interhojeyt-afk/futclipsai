#!/usr/bin/env python3
"""Renderiza um corte vertical BOTTOM do FUTCLIPS AI com FFmpeg."""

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
CARD_WIDTH = 960
CARD_HEIGHT = 176


def load_font(size: int) -> ImageFont.FreeTypeFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            return ImageFont.truetype(candidate, size=size)
    return ImageFont.load_default()


def make_title_card(title: str, output_path: Path) -> None:
    image = Image.new("RGBA", (CARD_WIDTH + 32, CARD_HEIGHT + 32), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    # Sombra leve e cartão branco arredondado, atravessando a divisão do layout.
    draw.rounded_rectangle(
        (16, 20, CARD_WIDTH + 16, CARD_HEIGHT + 20),
        radius=42,
        fill=(0, 0, 0, 75),
    )
    draw.rounded_rectangle(
        (16, 10, CARD_WIDTH + 16, CARD_HEIGHT + 10),
        radius=42,
        fill=(255, 255, 255, 255),
    )

    clean_title = " ".join(str(title or "FUTEBOL EM DESTAQUE").split()).strip()
    clean_title = clean_title[:84]

    font_size = 68
    wrapped = [clean_title]
    while font_size > 38:
        font = load_font(font_size)
        wrapped = textwrap.wrap(clean_title, width=max(16, int(font_size * 0.52))) or [clean_title]
        if len(wrapped) <= 2 and all(draw.textbbox((0, 0), line, font=font)[2] <= CARD_WIDTH - 92 for line in wrapped):
            break
        font_size -= 2

    font = load_font(font_size)
    line_heights = []
    line_widths = []
    for line in wrapped[:2]:
        box = draw.textbbox((0, 0), line, font=font, stroke_width=0)
        line_widths.append(box[2] - box[0])
        line_heights.append(box[3] - box[1])

    total_height = sum(line_heights) + max(0, len(line_heights) - 1) * 5
    y = 10 + (CARD_HEIGHT - total_height) / 2
    for line, line_width, line_height in zip(wrapped[:2], line_widths, line_heights):
        x = 16 + (CARD_WIDTH - line_width) / 2
        draw.text((x, y), line, font=font, fill=(15, 15, 15, 255))
        y += line_height + 5

    image.save(output_path, format="PNG", optimize=True)


def ass_timestamp(seconds: float) -> str:
    total_cs = max(0, int(round(seconds * 100)))
    hours, remain = divmod(total_cs, 360000)
    minutes, remain = divmod(remain, 6000)
    secs, centiseconds = divmod(remain, 100)
    return f"{hours}:{minutes:02}:{secs:02}.{centiseconds:02}"


def wrap_caption(text: str, max_chars: int = 30) -> str:
    lines = textwrap.wrap(" ".join(text.split()), width=max_chars)
    if len(lines) > 2:
        lines = [lines[0], " ".join(lines[1:])[:max_chars]]
    # ASS uses \\N to force a line break.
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
                start, end = float(item.get("start")), float(item.get("end"))
                word = str(item.get("word", "")).strip()
            except (TypeError, ValueError):
                continue
            if word and end > clip_start and start < clip_end and end > start:
                valid_words.append({"start": max(start, clip_start), "end": min(end, clip_end), "word": word})
        if valid_words:
            words.extend(valid_words)
        else:
            text = str(segment.get("text", "")).strip()
            if text:
                fallback_segments.append({"start": max(seg_start, clip_start), "end": min(seg_end, clip_end), "text": text})

    groups = []
    current = []
    for word in words:
        if current:
            elapsed = word["end"] - current[0]["start"]
            combined = " ".join(item["word"] for item in current + [word])
            if len(current) >= 4 or elapsed > 2.1 or len(combined) > 34:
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
        "Style: Default,DejaVu Sans,34,&H00FFFFFF,&H000000FF,&H00101010,&H64000000,-1,0,0,0,100,100,0,0,1,4,1,2,60,60,80,1",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    for start, end, caption in sorted(entries):
        # Posição fixa no terço inferior da metade superior, evitando o cartão de título.
        lines.append(
            f"Dialogue: 0,{ass_timestamp(start)},{ass_timestamp(end)},Default,,0,0,0,,{{\\an2\\pos(540,810)}}{caption}"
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

        # Caminhos temporários do runner não têm dois pontos; protegemos aspas e barras.
        ass_name = str(ass_path).replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
        force_style = (
            "FontName=DejaVu Sans,FontSize=34,Bold=1,"
            "PrimaryColour=&H00FFFFFF,OutlineColour=&H00101010,"
            "BorderStyle=1,Outline=4,Shadow=1,Alignment=2,MarginV=80"
        )
        filter_graph = (
            "[0:v]split=2[bgsrc][fgsrc];"
            "[bgsrc]scale=1080:960:force_original_aspect_ratio=increase,"
            "crop=1080:960,boxblur=24:4,eq=brightness=-0.10:saturation=0.82[bg];"
            "[fgsrc]scale=1080:960:force_original_aspect_ratio=decrease[fg];"
            "[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,"
            f"subtitles=filename='{ass_name}'[top];"
            "[1:v]scale=960:960:force_original_aspect_ratio=decrease,"
            "pad=1080:960:(ow-iw)/2:(oh-ih)/2:color=0xD71920,setsar=1[bottom];"
            "[top][bottom]vstack=inputs=2[stack];"
            "[2:v]format=rgba[card];"
            "[stack][card]overlay=(W-w)/2:870:format=auto,format=yuv420p[vout]"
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
            "-crf", "22", "-maxrate", "6M", "-bufsize", "12M",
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
