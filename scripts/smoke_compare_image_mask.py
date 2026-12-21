#!/usr/bin/env python3
"""Адресный smoke-тест для scripts/compare_image_mask.py.

Создаёт синтетические PNG через минимальный энкодер на stdlib (struct+zlib),
запускает CLI как подпроцесс (список аргументов, без shell) и проверяет
метрики/отказы. Покрывает обязательные сценарии:
  1. совпадение source/output;
  2. один изменённый пиксель вне маски;
  3. изменения только внутри маски;
  4. разный размер;
  5. мягкая маска (промежуточные значения);
  6. полностью белая маска (пустая сохраняемая область);
  7. изображение с альфа-каналом;
  8. отклонение PNG с цветовыми тегами (iCCP/gAMA/cHRM/sRGB/cICP/mDCV/cLLI/eXIf);
  9. отклонение повреждённого CRC чанка;
 10. отклонение отсутствующего IEND;
 11. отклонение лишних данных после IEND;
 12. отклонение дублирующегося IHDR;
 13. input_sha256 совпадает с независимым хешем байтов и меняется при правке.

Тест ничего не пишет вне временной директории и не обращается к сети.
"""

from __future__ import annotations

import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "compare_image_mask.py")

W, H = 8, 6
BASE_RGB = (100, 150, 200)
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# Цветовые/метаданные чанки, которые CLI обязан отклонять (тип -> пробные данные).
COLOR_TAG_CHUNKS = {
    b"iCCP": b"\x00\x00\x00\x00",
    b"gAMA": struct.pack(">I", 45455),
    b"cHRM": bytes(32),
    b"sRGB": b"\x00",
    b"cICP": bytes(4),
    b"mDCV": bytes(24),
    b"cLLI": bytes(16),
    b"eXIf": b"Exif\x00\x00",
}


# --- Минимальный PNG-энкодер (только 8 бит, без интерлейса) -----------------
def _chunk(chunk_type: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + chunk_type
        + data
        + struct.pack(">I", zlib.crc32(chunk_type + data) & 0xFFFFFFFF)
    )


def build_png(
    width: int,
    height: int,
    color_type: int,
    pixel_bytes: bytes,
    extra_chunks: list[tuple[bytes, bytes]] | None = None,
) -> bytes:
    """Собирает валидный PNG в память; extra_chunks вставляются после IHDR."""
    channels = {0: 1, 2: 3, 6: 4}[color_type]
    if len(pixel_bytes) != width * height * channels:
        raise ValueError("несовпадение длины пиксельных данных")
    row_bytes = width * channels
    scanlines = bytearray()
    for y in range(height):
        scanlines.append(0)  # фильтр None
        scanlines += pixel_bytes[y * row_bytes : (y + 1) * row_bytes]
    idat = zlib.compress(bytes(scanlines), 9)
    ihdr = _chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0))
    extra = b"".join(_chunk(t, d) for t, d in (extra_chunks or []))
    return PNG_SIGNATURE + ihdr + extra + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def write_png(
    path: str,
    width: int,
    height: int,
    color_type: int,
    pixel_bytes: bytes,
    extra_chunks: list[tuple[bytes, bytes]] | None = None,
) -> None:
    with open(path, "wb") as fh:
        fh.write(build_png(width, height, color_type, pixel_bytes, extra_chunks))


def solid_rgb(width: int, height: int, rgb=BASE_RGB) -> bytes:
    return bytes(list(rgb) * (width * height))


def build_mask(width: int, height: int) -> bytes:
    """Центральный прямоугольник — разрешённая зона (255), остальное — сохраняемая (0)."""
    mask = bytearray(width * height)
    for y in range(height):
        for x in range(width):
            if 2 <= x < 6 and 1 <= y < 5:
                mask[y * width + x] = 255
    return bytes(mask)


def set_pixel_rgb(buf: bytearray, width: int, x: int, y: int, rgb) -> None:
    base = (y * width + x) * 3
    buf[base : base + 3] = bytes(rgb)


# --- Мутации для тестов отказов ---------------------------------------------
def corrupt_idat_data(png_bytes: bytes) -> bytes:
    """Инвертирует байт внутри данных IDAT, ломая CRC этого чанка."""
    data = bytearray(png_bytes)
    # Первый чанк — IHDR: 8 (сигнатура) + 4 (len) + 4 (type) + 13 (data) + 4 (crc).
    idat_len = struct.unpack(">I", data[33:37])[0]
    idat_data_start = 33 + 8
    pos = idat_data_start + idat_len // 2
    data[pos] ^= 0xFF
    return bytes(data)


def omit_iend(png_bytes: bytes) -> bytes:
    """Убирает последний чанк IEND (ровно 12 байт)."""
    return png_bytes[:-12]


def append_trailing(png_bytes: bytes) -> bytes:
    """Добавляет лишние байты после IEND."""
    return png_bytes + b"TRAILING-JUNK"


def duplicate_ihdr(png_bytes: bytes) -> bytes:
    """Вставляет копию первого чанка IHDR сразу после него."""
    data = bytearray(png_bytes)
    ihdr_chunk = bytes(data[8:33])  # первый чанк IHDR (25 байт)
    return bytes(data[:33] + ihdr_chunk + data[33:])


# --- Запуск CLI --------------------------------------------------------------
def run_cli(source: str, output: str, mask: str):
    proc = subprocess.run(
        [sys.executable, CLI, source, output, mask],
        capture_output=True,
        text=True,
        check=False,
    )
    payload = None
    if proc.stdout.strip():
        try:
            payload = json.loads(proc.stdout)
        except json.JSONDecodeError:
            payload = None
    return proc.returncode, payload, proc.stdout, proc.stderr


# --- Проверки ---------------------------------------------------------------
class Checks:
    def __init__(self) -> None:
        self.failures: list[str] = []

    def ok(self, condition: bool, label: str) -> None:
        if not condition:
            self.failures.append(label)

    def eq(self, actual, expected, label: str) -> None:
        if actual != expected:
            self.failures.append(f"{label}: ожидалось {expected!r}, получено {actual!r}")


def main() -> int:
    checks = Checks()
    with tempfile.TemporaryDirectory(prefix="maskdiff_smoke_") as tmp:

        def p(name: str) -> str:
            return os.path.join(tmp, name)

        def write_bytes(name: str, data: bytes) -> str:
            path = p(name)
            with open(path, "wb") as fh:
                fh.write(data)
            return path

        mask_path = p("mask.png")
        write_png(mask_path, W, H, 0, build_mask(W, H))
        base_out = p("out_base.png")
        write_png(base_out, W, H, 2, solid_rgb(W, H))

        # 1. Совпадение source/output.
        src = p("src_identical.png")
        out = p("out_identical.png")
        write_png(src, W, H, 2, solid_rgb(W, H))
        write_png(out, W, H, 2, solid_rgb(W, H))
        code, payload, _, _ = run_cli(src, out, mask_path)
        checks.eq(code, 0, "identical: exit code")
        checks.ok(payload is not None, "identical: JSON на выводе")
        if payload:
            checks.eq(payload["changed_pixels_outside_mask"], 0, "identical: changed_pixels")
            checks.eq(payload["differing_rgb_channel_count_outside_mask"], 0, "identical: channels")
            checks.eq(payload["max_rgb_channel_delta_outside_mask"], 0, "identical: max_delta")
            checks.eq(payload["comparison_region"], {"width": W, "height": H}, "identical: region")

        # 2. Один изменённый пиксель вне маски (в сохраняемой зоне, угол 0,0).
        src2 = p("src_one.png")
        out2 = p("out_one.png")
        write_png(src2, W, H, 2, solid_rgb(W, H))
        buf = bytearray(solid_rgb(W, H))
        set_pixel_rgb(buf, W, 0, 0, (100, 150, 255))  # delta по синему = 55
        write_png(out2, W, H, 2, bytes(buf))
        code, payload, _, _ = run_cli(src2, out2, mask_path)
        checks.eq(code, 0, "one_pixel: exit code")
        if payload:
            checks.eq(payload["changed_pixels_outside_mask"], 1, "one_pixel: changed_pixels")
            checks.eq(payload["differing_rgb_channel_count_outside_mask"], 1, "one_pixel: channels")
            checks.eq(payload["max_rgb_channel_delta_outside_mask"], 55, "one_pixel: max_delta")

        # 3. Изменения только внутри маски (разрешённая зона, пиксель 3,2).
        src3 = p("src_inside.png")
        out3 = p("out_inside.png")
        write_png(src3, W, H, 2, solid_rgb(W, H))
        buf = bytearray(solid_rgb(W, H))
        set_pixel_rgb(buf, W, 3, 2, (10, 20, 30))  # внутри разрешённой зоны
        write_png(out3, W, H, 2, bytes(buf))
        code, payload, _, _ = run_cli(src3, out3, mask_path)
        checks.eq(code, 0, "inside_only: exit code")
        if payload:
            checks.eq(payload["changed_pixels_outside_mask"], 0, "inside_only: changed_pixels")
            checks.eq(payload["differing_rgb_channel_count_outside_mask"], 0, "inside_only: channels")

        # 4. Разный размер (output меньше source).
        src4 = p("src_size.png")
        out4 = p("out_size.png")
        write_png(src4, W, H, 2, solid_rgb(W, H))
        write_png(out4, W // 2, H // 2, 2, solid_rgb(W // 2, H // 2))
        code, payload, _, _ = run_cli(src4, out4, mask_path)
        checks.eq(code, 1, "size_mismatch: exit code")
        checks.ok(payload is not None and "error" in payload, "size_mismatch: JSON-ошибка")

        # 5. Мягкая маска (промежуточное значение 128).
        soft_mask = p("mask_soft.png")
        soft = bytearray(build_mask(W, H))
        soft[0] = 128  # промежуточное значение в сохраняемой зоне
        write_png(soft_mask, W, H, 0, bytes(soft))
        src5 = p("src_soft.png")
        out5 = p("out_soft.png")
        write_png(src5, W, H, 2, solid_rgb(W, H))
        write_png(out5, W, H, 2, solid_rgb(W, H))
        code, payload, _, _ = run_cli(src5, out5, soft_mask)
        checks.eq(code, 1, "soft_mask: exit code")
        checks.ok(payload is not None and "error" in payload, "soft_mask: JSON-ошибка")

        # 6. Полностью белая маска (пустая сохраняемая область).
        white_mask = p("mask_white.png")
        write_png(white_mask, W, H, 0, bytes([255] * (W * H)))
        src6 = p("src_white.png")
        out6 = p("out_white.png")
        write_png(src6, W, H, 2, solid_rgb(W, H))
        write_png(out6, W, H, 2, solid_rgb(W, H))
        code, payload, _, _ = run_cli(src6, out6, white_mask)
        checks.eq(code, 1, "white_mask: exit code")
        checks.ok(payload is not None and "error" in payload, "white_mask: JSON-ошибка")

        # 7. Альфа-канал (source в RGBA, color type 6).
        src7 = p("src_alpha.png")
        out7 = p("out_alpha.png")
        alpha_pixels = bytearray()
        for _ in range(W * H):
            alpha_pixels += bytes(list(BASE_RGB) + [255])
        write_png(src7, W, H, 6, bytes(alpha_pixels))
        write_png(out7, W, H, 2, solid_rgb(W, H))
        code, payload, _, _ = run_cli(src7, out7, mask_path)
        checks.eq(code, 1, "alpha: exit code")
        checks.ok(payload is not None and "error" in payload, "alpha: JSON-ошибка")

        # 8. Цветовые теги отклоняются (каждый тег отдельно).
        for tag, data in COLOR_TAG_CHUNKS.items():
            src_tag = p(f"src_tag_{tag.decode()}.png")
            write_png(src_tag, W, H, 2, solid_rgb(W, H), extra_chunks=[(tag, data)])
            code, payload, _, _ = run_cli(src_tag, base_out, mask_path)
            checks.eq(code, 1, f"color_tag {tag.decode()}: exit code")
            checks.ok(
                payload is not None and "error" in payload,
                f"color_tag {tag.decode()}: JSON-ошибка",
            )

        # 9. Повреждённый CRC чанка отклоняется.
        valid_src_bytes = build_png(W, H, 2, solid_rgb(W, H))
        src9 = write_bytes("src_crc_corrupt.png", corrupt_idat_data(valid_src_bytes))
        code, payload, _, _ = run_cli(src9, base_out, mask_path)
        checks.eq(code, 1, "corrupt_crc: exit code")
        checks.ok(payload is not None and "error" in payload, "corrupt_crc: JSON-ошибка")

        # 10. Отсутствующий IEND отклоняется.
        src10 = write_bytes("src_no_iend.png", omit_iend(valid_src_bytes))
        code, payload, _, _ = run_cli(src10, base_out, mask_path)
        checks.eq(code, 1, "no_iend: exit code")
        checks.ok(payload is not None and "error" in payload, "no_iend: JSON-ошибка")

        # 11. Лишние данные после IEND отклоняются.
        src11 = write_bytes("src_trailing.png", append_trailing(valid_src_bytes))
        code, payload, _, _ = run_cli(src11, base_out, mask_path)
        checks.eq(code, 1, "trailing: exit code")
        checks.ok(payload is not None and "error" in payload, "trailing: JSON-ошибка")

        # 12. Дублирующийся IHDR отклоняется.
        src12 = write_bytes("src_dup_ihdr.png", duplicate_ihdr(valid_src_bytes))
        code, payload, _, _ = run_cli(src12, base_out, mask_path)
        checks.eq(code, 1, "dup_ihdr: exit code")
        checks.ok(payload is not None and "error" in payload, "dup_ihdr: JSON-ошибка")

        # 13. input_sha256 = хеш ограниченно прочитанных bytes, отправленных на декодирование.
        src13 = p("src_sha.png")
        out13 = p("out_sha.png")
        write_png(src13, W, H, 2, solid_rgb(W, H))
        write_png(out13, W, H, 2, solid_rgb(W, H))
        code, payload, _, _ = run_cli(src13, out13, mask_path)
        checks.eq(code, 0, "sha: exit code")
        checks.ok(payload is not None and "input_sha256" in payload, "sha: поле input_sha256")
        if payload and "input_sha256" in payload:
            sha = payload["input_sha256"]
            checks.ok(
                set(sha.keys()) == {"source", "output", "mask"},
                "sha: ключи source/output/mask",
            )
            # Независимо вычисляем SHA-256 исходных байтов PNG-файлов.
            with open(src13, "rb") as fh:
                src13_bytes = fh.read()
            with open(out13, "rb") as fh:
                out13_bytes = fh.read()
            with open(mask_path, "rb") as fh:
                mask13_bytes = fh.read()
            checks.eq(sha["source"], hashlib.sha256(src13_bytes).hexdigest(), "sha: source")
            checks.eq(sha["output"], hashlib.sha256(out13_bytes).hexdigest(), "sha: output")
            checks.eq(sha["mask"], hashlib.sha256(mask13_bytes).hexdigest(), "sha: mask")
            # Изменение содержимого source должно дать иной hash.
            changed = bytearray(solid_rgb(W, H))
            changed[0] = (changed[0] + 1) % 256
            write_png(src13, W, H, 2, bytes(changed))
            code2, payload2, _, _ = run_cli(src13, out13, mask_path)
            checks.eq(code2, 0, "sha_changed: exit code")
            if payload2 and "input_sha256" in payload2:
                sha2 = payload2["input_sha256"]
                checks.ok(
                    sha2["source"] != sha["source"],
                    "sha: изменённое содержимое даёт иной hash",
                )
                checks.eq(sha2["output"], sha["output"], "sha: output hash не изменился")
                checks.eq(sha2["mask"], sha["mask"], "sha: mask hash не изменился")


        # 14–16. Контрпримеры Claude: полярность, асимметрия и минимальная дельта.
        for label, width, mask_values, changed_index, channel in (
            ("all_black", 4, [0, 0, 0, 0], 2, 0),
            ("asymmetric", 4, [255, 0, 0, 0], 3, 0),
            ("one_level", 4, [255, 0, 0, 0], 2, 2),
        ):
            source = bytes([100, 100, 100] * width)
            result = bytearray(source)
            result[changed_index * 3 + channel] += 1
            src_case, out_case, mask_case = p(f"{label}_source.png"), p(f"{label}_output.png"), p(f"{label}_mask.png")
            write_png(src_case, width, 1, 2, source)
            write_png(out_case, width, 1, 2, bytes(result))
            write_png(mask_case, width, 1, 0, bytes(mask_values))
            code, payload, _, _ = run_cli(src_case, out_case, mask_case)
            checks.eq(code, 0, f"{label}: exit code")
            checks.ok(payload is not None, f"{label}: JSON")
            if payload:
                checks.eq(payload["changed_pixels_outside_mask"], 1, f"{label}: pixels")
                checks.eq(payload["differing_rgb_channel_count_outside_mask"], 1, f"{label}: channels")
                checks.eq(payload["max_rgb_channel_delta_outside_mask"], 1, f"{label}: delta")

    if checks.failures:
        print("SMOKE FAIL:")
        for failure in checks.failures:
            print(f"  - {failure}")
        return 1
    print("SMOKE OK: все сценарии (1-16) прошли.")
    return 0


if __name__ == "__main__":
    sys.exit(main())