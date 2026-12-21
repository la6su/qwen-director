#!/usr/bin/env python3
"""Минимальная автономная CLI-проверка изменения пикселей вне заданной маски.

Назначение
-----------
Инструмент сравнивает исходное изображение (source) с результатом image-edit
(output) и считает ТОЧНЫЕ метрики отличий только вне явно заданной маски.
Это диагностическая проверка: она НЕ выносит вердикт pass/fail и НЕ использует
пороги. Решение о допустимости принимает вызывающая сторона.

Семантика маски (явно)
----------------------
  * БЕЛЫЙ (255) — разрешённая область: изменения здесь допустимы.
  * ЧЁРНЫЙ (0)  — сохраняемая область: пиксели обязаны совпадать с source.

Входные данные
--------------
Принимаются ровно три пути: source, output, mask. Все три — локальные PNG.
Требования строгие; любое отклонение приводит к понятной ошибке и коду 1:
  * одинаковые размеры у всех трёх изображений;
  * однокадровые изображения (APNG/анимация отклоняются);
  * без прозрачности (tRNS и альфа-каналы отклоняются);
  * битность ровно 8;
  * без интерлейса;
  * source/output — 8-битный RGB (color type 2);
  * mask — 8-битный grayscale (color type 0) со значениями строго 0 или 255.

Целостность PNG
---------------
Проверяются сигнатура, CRC каждого чанка, единственность IHDR и наличие непустых IDAT,
корректный IEND и отсутствие данных после IEND. Каждый файл читается один раз
ограниченным read (лимит применяется во время чтения, max+1), и эти же bytes
передаются в ImageMagick через stdin (png:-). Валидация и декодирование
работают с одним и тем же буфером, поэтому подмена файла между проверкой и
чтением не обходит валидацию.

О цветовой интерпретации (честное ограничение)
-----------------------------------------------
Инструмент сравнивает сырые хранимые значения пикселей и НЕ выполняет
управление цветом. Чтобы не гадать о цветовой интерпретации, PNG с любыми
чанками цвета/метаданных отклоняются: iCCP, gAMA, cHRM, sRGB, cICP, mDCV,
cLLI, eXIf. ВАЖНО: отсутствие этих тегов НЕ доказывает, что у PNG есть
семантически достоверное цветовое пространство. Инструмент лишь констатирует,
что явных метаданных цвета нет, и трактует сырые значения «как есть».
Достоверность цветового пространства вызывающая сторона должна обеспечивать
отдельно; данная проверка этого не гарантирует.

Что считается
-------------
Вне маски (где mask == 0) подсчитываются:
  * точное число отличающихся RGB-каналов;
  * максимальная величина (абсолютная разность) отличающегося канала;
  * число изменённых пикселей (хотя бы один канал отличается);
а также размеры сравниваемой области и размеры сохраняемой/разрешённой зон.

В успешный JSON также включается поле input_sha256 (ключи source/output/mask):
SHA-256 ровно тех ограниченно прочитанных bytes, которые отправлены на
декодирование. Файлы для хеширования повторно не открываются.

Гарантии
--------
  * Никакой записи изображений на диск и никаких сетевых обращений.
  * Никаких изменения размеров/ориентации и скрытой цветовой коррекции.
  * При неопределённом цветовом профиле/битности — отказ.
  * Пустая сохраняемая область (маска полностью белая) — явный отказ.
  * Ограничены размер входа (во время read) и число пикселей.
  * Пути и логи не печатаются; выводятся только пользовательские диагностики.
  * Внешний вызов ImageMagick — только списком аргументов, без shell.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import struct
import subprocess
import sys
import zlib

# --- Ограничения входа -------------------------------------------------------
MAX_FILE_BYTES = 64 * 1024 * 1024          # 64 MiB на файл
MAX_PIXELS = 16_000_000                    # суммарное число пикселей на изображение
DECODE_TIMEOUT_SECONDS = 60                # таймаут на один вызов magick

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# Чанки, которые делают вход непригодным для строгого сравнения.
# Значение — человекочитаемая причина отказа.
REJECTED_CHUNKS = {
    # Цветовая интерпретация / метаданные цвета.
    b"iCCP": "внедрённый цветовой профиль ICC",
    b"gAMA": "чанк гаммы gAMA",
    b"cHRM": "чанк хроматичности cHRM",
    b"sRGB": "чанк цветового пространства sRGB",
    b"cICP": "чанк цветовой интерпретации cICP",
    b"mDCV": "чанк объёма мастер-дисплея mDCV",
    b"cLLI": "чанк уровней яркости контента cLLI",
    b"eXIf": "чанк EXIF-метаданных eXIf",
    # Многокадровость и прозрачность.
    b"acTL": "анимация APNG (многокадровый формат)",
    b"fcTL": "кадры APNG (многокадровый формат)",
    b"fdAT": "данные кадров APNG (многокадровый формат)",
    b"tRNS": "прозрачность (tRNS)",
}

# Цветовые типы PNG (IHDR.color_type).
COLOR_TYPE_GRAY = 0
COLOR_TYPE_RGB = 2
COLOR_TYPE_PALETTE = 3
COLOR_TYPE_GRAY_ALPHA = 4
COLOR_TYPE_RGBA = 6


class CompareError(Exception):
    """Отказ по понятной пользовательской причине."""


def emit_error(message: str) -> "None":
    """Печатает JSON-диагностику отказа и завершает работу с кодом 1."""
    print(json.dumps({"error": message}, ensure_ascii=False))
    sys.exit(1)


def emit_result(payload: dict) -> "None":
    """Печатает итоговый JSON и завершает работу с кодом 0."""
    print(json.dumps(payload, ensure_ascii=False))
    sys.exit(0)


# --- Валидация путей и ограниченное чтение -----------------------------------
def resolve_local_path(raw_path: str, role: str) -> str:
    """Возвращает абсолютный путь локального обычного файла или отказывает.

    Пути в сообщениях об ошибках не раскрываются — только роль аргумента.
    Ограничение размера применяется отдельно, во время чтения (см. read_bounded).
    """
    if not raw_path:
        raise CompareError(f"{role}: пустой путь")
    if "://" in raw_path:
        raise CompareError(f"{role}: удалённые/URL-пути не допускаются")
    if raw_path.startswith("-"):
        raise CompareError(f"{role}: путь не должен начинаться с '-'")
    try:
        real = os.path.realpath(raw_path)
    except OSError as exc:
        raise CompareError(f"{role}: не удалось разрешить путь") from exc
    if not os.path.isfile(real):
        raise CompareError(f"{role}: файл не существует или не является обычным файлом")
    return real


def read_bounded_png(real_path: str, role: str) -> bytes:
    """Один ограниченный read файла: лимит применяется во время чтения (max+1).

    Читается не более MAX_FILE_BYTES+1 байт; если данных больше лимита — отказ.
    Ошибки чтения превращаются в JSON-диагностику.
    """
    try:
        with open(real_path, "rb") as fh:
            data = fh.read(MAX_FILE_BYTES + 1)
    except OSError as exc:
        raise CompareError(f"{role}: не удалось прочитать файл") from exc
    if len(data) > MAX_FILE_BYTES:
        raise CompareError(
            f"{role}: размер файла превышает лимит {MAX_FILE_BYTES} байт"
        )
    if not data:
        raise CompareError(f"{role}: файл пуст")
    return data


# --- Разбор структуры PNG ----------------------------------------------------
def parse_png_structure(data: bytes, role: str) -> dict:
    """Разбирает чанки PNG, проверяя CRC, IEND и структуру заголовка.

    Отказывает на повреждённом потоке, несовпадении CRC чанков, отсутствии или
    дублировании IHDR, отсутствии IDAT/IEND, лишних данных после IEND и на
    запрещённых чанках. Битность/цветовой тип/интерлейс проверяются отдельно.
    """
    if not data.startswith(PNG_SIGNATURE):
        raise CompareError(f"{role}: файл не является PNG (нет сигнатуры)")

    pos = len(PNG_SIGNATURE)
    total = len(data)
    header = None
    has_idat = False
    rejected: list[str] = []
    found_iend = False

    while pos + 8 <= total:
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        chunk_type = data[pos + 4 : pos + 8]
        # Должно хватить байт на данные чанка и его CRC.
        if length > total - (pos + 12):
            raise CompareError(f"{role}: некорректная длина чанка PNG")
        chunk_data = data[pos + 8 : pos + 8 + length]
        stored_crc = struct.unpack(">I", data[pos + 8 + length : pos + 12 + length])[0]
        computed_crc = zlib.crc32(chunk_type + chunk_data) & 0xFFFFFFFF
        if stored_crc != computed_crc:
            raise CompareError(
                f"{role}: несовпадение CRC чанка {chunk_type.decode('ascii', 'replace')}"
            )

        if chunk_type == b"IHDR":
            if header is not None:
                raise CompareError(f"{role}: дублирующийся чанк IHDR")
            if length != 13:
                raise CompareError(f"{role}: некорректный размер IHDR")
            header = struct.unpack(">IIBBBBB", chunk_data)
        elif chunk_type == b"IDAT":
            if length == 0:
                raise CompareError(f"{role}: пустой IDAT")
            has_idat = True
        elif chunk_type in REJECTED_CHUNKS:
            rejected.append(REJECTED_CHUNKS[chunk_type])
        elif chunk_type == b"IEND":
            if length != 0:
                raise CompareError(f"{role}: некорректный размер IEND")
            found_iend = True
            pos += 12 + length
            break
        pos += 12 + length

    if header is None:
        raise CompareError(f"{role}: отсутствует IHDR")
    if not has_idat:
        raise CompareError(f"{role}: отсутствуют данные изображения (IDAT)")
    if not found_iend:
        raise CompareError(f"{role}: отсутствует IEND")
    if pos != total:
        raise CompareError(f"{role}: обнаружены лишние данные после IEND")
    if rejected:
        raise CompareError(f"{role}: отклонено — {', '.join(rejected)}")

    width, height, bit_depth, color_type, _comp, _filt, interlace = header
    if width == 0 or height == 0:
        raise CompareError(f"{role}: нулевые размеры изображения")
    return {
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "color_type": color_type,
        "interlace": interlace,
    }


def validate_image_role(meta: dict, role: str, expect_color_type: int) -> None:
    """Проверяет битность, интерлейс и цветовой тип под роль аргумента."""
    if meta["bit_depth"] != 8:
        raise CompareError(
            f"{role}: требуется 8-битное изображение, получена битность {meta['bit_depth']}"
        )
    if meta["interlace"] != 0:
        raise CompareError(f"{role}: интерлейсованный PNG не поддерживается")
    if meta["color_type"] != expect_color_type:
        raise CompareError(
            f"{role}: неподдерживаемый цветовой тип PNG {meta['color_type']} "
            f"(ожидается {expect_color_type})"
        )
    if meta["width"] * meta["height"] > MAX_PIXELS:
        raise CompareError(
            f"{role}: число пикселей {meta['width'] * meta['height']} превышает лимит {MAX_PIXELS}"
        )


# --- Декодирование через ImageMagick из тех же bytes (stdin) ----------------
def magick_decode_png(
    png_bytes: bytes, sample_format: str, expected_bytes: int, role: str
) -> bytes:
    """Читает пиксели как raw 8-бит из уже проверенных bytes через stdin magick.

    Команда строится списком аргументов (без shell); вход — png:- (PNG из stdin),
    выход — RGB:- или GRAY:- в stdout. Никакой цветовой коррекции: вход уже
    проверен как 8-битный без цветовых тегов.
    """
    cmd = ["magick", "png:-", "-depth", "8", f"{sample_format}:-"]
    try:
        proc = subprocess.run(
            cmd,
            input=png_bytes,
            capture_output=True,
            timeout=DECODE_TIMEOUT_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise CompareError(f"{role}: превышен таймаут декодирования") from exc
    except FileNotFoundError as exc:
        raise CompareError("ImageMagick (magick) не найден в окружении") from exc
    except OSError as exc:
        raise CompareError(f"{role}: ошибка запуска ImageMagick") from exc
    if proc.returncode != 0:
        # stderr magick может содержать служебные данные — не раскрываем их.
        raise CompareError(f"{role}: не удалось декодировать изображение")
    raw = proc.stdout
    if len(raw) != expected_bytes:
        raise CompareError(
            f"{role}: несоответствие размера декодированных данных "
            f"(получено {len(raw)}, ожидалось {expected_bytes})"
        )
    return raw


# --- Сравнение вне маски -----------------------------------------------------
def compare_outside_mask(src: bytes, out: bytes, mask: bytes) -> dict:
    """Считает точные метрики отличий там, где mask == 0 (сохраняемая зона)."""
    changed_pixels = 0
    differing_channels = 0
    max_delta = 0
    preserved_pixels = 0

    for index, mask_value in enumerate(mask):
        if mask_value != 0:
            continue  # разрешённая зона (255) — пропускаем
        preserved_pixels += 1
        base = index * 3
        d0 = src[base] - out[base]
        d1 = src[base + 1] - out[base + 1]
        d2 = src[base + 2] - out[base + 2]
        a0 = d0 if d0 >= 0 else -d0
        a1 = d1 if d1 >= 0 else -d1
        a2 = d2 if d2 >= 0 else -d2
        if a0 or a1 or a2:
            changed_pixels += 1
            differing_channels += (1 if a0 else 0) + (1 if a1 else 0) + (1 if a2 else 0)
            local_max = a0 if a0 > a1 else a1
            if a2 > local_max:
                local_max = a2
            if local_max > max_delta:
                max_delta = local_max

    return {
        "changed_pixels_outside_mask": changed_pixels,
        "differing_rgb_channel_count_outside_mask": differing_channels,
        "max_rgb_channel_delta_outside_mask": max_delta,
        "preserved_pixel_count": preserved_pixels,
    }


# --- Основной сценарий -------------------------------------------------------
def run(source_path: str, output_path: str, mask_path: str) -> dict:
    src_real = resolve_local_path(source_path, "source")
    out_real = resolve_local_path(output_path, "output")
    mask_real = resolve_local_path(mask_path, "mask")

    # Один ограниченный read каждого файла; эти же bytes уходят в magick через stdin.
    src_data = read_bounded_png(src_real, "source")
    out_data = read_bounded_png(out_real, "output")
    mask_data = read_bounded_png(mask_real, "mask")

    # SHA-256 ровно тех ограниченно прочитанных bytes, что отправлены на декодирование.
    # Файлы повторно не открываются: хеш считается по уже прочитанному буферу.
    src_sha256 = hashlib.sha256(src_data).hexdigest()
    out_sha256 = hashlib.sha256(out_data).hexdigest()
    mask_sha256 = hashlib.sha256(mask_data).hexdigest()

    src_struct = parse_png_structure(src_data, "source")
    out_struct = parse_png_structure(out_data, "output")
    mask_struct = parse_png_structure(mask_data, "mask")

    validate_image_role(src_struct, "source", COLOR_TYPE_RGB)
    validate_image_role(out_struct, "output", COLOR_TYPE_RGB)
    validate_image_role(mask_struct, "mask", COLOR_TYPE_GRAY)

    width = src_struct["width"]
    height = src_struct["height"]
    if out_struct["width"] != width or out_struct["height"] != height:
        raise CompareError(
            "размеры output не совпадают с source "
            f"(source {width}x{height}, output {out_struct['width']}x{out_struct['height']})"
        )
    if mask_struct["width"] != width or mask_struct["height"] != height:
        raise CompareError(
            "размеры mask не совпадают с source "
            f"(source {width}x{height}, mask {mask_struct['width']}x{mask_struct['height']})"
        )

    total_pixels = width * height
    src_raw = magick_decode_png(src_data, "RGB", total_pixels * 3, "source")
    out_raw = magick_decode_png(out_data, "RGB", total_pixels * 3, "output")
    mask_raw = magick_decode_png(mask_data, "GRAY", total_pixels, "mask")

    # Маска: только строгие 0/255.
    if mask_raw.count(0) + mask_raw.count(255) != total_pixels:
        raise CompareError(
            "маска должна быть grayscale 8 бит со значениями строго 0 или 255 "
            "(обнаружены промежуточные/«мягкие» значения)"
        )

    preserved_pixels = mask_raw.count(0)
    allowed_pixels = mask_raw.count(255)
    if preserved_pixels == 0:
        raise CompareError(
            "пустая сохраняемая область: маска полностью белая (255), "
            "нечего проверять на сохранение"
        )

    metrics = compare_outside_mask(src_raw, out_raw, mask_raw)

    return {
        "comparison_region": {"width": width, "height": height},
        "input_sha256": {
            "source": src_sha256,
            "output": out_sha256,
            "mask": mask_sha256,
        },
        "changed_pixels_outside_mask": metrics["changed_pixels_outside_mask"],
        "differing_rgb_channel_count_outside_mask": metrics[
            "differing_rgb_channel_count_outside_mask"
        ],
        "max_rgb_channel_delta_outside_mask": metrics["max_rgb_channel_delta_outside_mask"],
        "preserved_pixel_count": preserved_pixels,
        "allowed_pixel_count": allowed_pixels,
        "total_pixel_count": total_pixels,
        "mask_semantics": "white(255)=allowed_to_change; black(0)=must_preserve",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Сравнение пикселей вне маски (белый 255 = разрешено менять, "
            "чёрный 0 = сохранять). Возвращает JSON-метрики без pass/fail."
        )
    )
    parser.add_argument("source", help="путь к исходному PNG (8-бит RGB)")
    parser.add_argument("output", help="путь к результату image-edit PNG (8-бит RGB)")
    parser.add_argument("mask", help="путь к маске PNG (8-бит grayscale, строго 0/255)")
    args = parser.parse_args(argv)

    try:
        result = run(args.source, args.output, args.mask)
    except CompareError as exc:
        emit_error(str(exc))
        return 1
    emit_result(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
