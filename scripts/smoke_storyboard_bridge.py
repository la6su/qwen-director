#!/usr/bin/env python3
"""smoke моста scripts/storyboard_bridge.py.

Реальный upstream StoryboardStore (QWEN_STORYBOARD_ROOT из окружения запуска),
временный каталог данных, БЕЗ облака/LLM/БД/GPU/ComfyUI. Пути и интерпретатор
берутся ТОЛЬКО из окружения вызова:

    QWEN_STORYBOARD_ROOT=/путь/к/upstream QWEN_STORYBOARD_PYTHON=/путь/к/python \
    python3 scripts/smoke_storyboard_bridge.py

Позитивы: статус, создание примера «The Next Stop» и чистой доски, ручные
шоты и их правка, кроп/редактирование ассетов, import_detail_reference,
select_keyframe, структурированный prompt через set_prompt, save_plan и
версии плана, экспорт, чтение ассета, несколько досок.
Отказы: неизвестная команда, неверный формат ID, чужая ревизия (конфликт),
устаревший basis промпта, кроп вне границ, лимиты изображений, недоступный
сервер модели (probe/analyse/write), невалидный JSON во stdin, выход за
границы каталога данных.
"""

import json
import os
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import zlib
from pathlib import Path

UPSTREAM_ROOT = os.environ.get('QWEN_STORYBOARD_ROOT', '')
PYTHON = os.environ.get('QWEN_STORYBOARD_PYTHON', '')
BRIDGE = Path(__file__).resolve().parent / 'storyboard_bridge.py'
CHECKS = 0


def check(condition, label):
    global CHECKS
    CHECKS += 1
    if not condition:
        raise AssertionError(f'FAILED: {label}')
    print(f'  ok: {label}')


def make_png(path: Path, width: int, height: int):
    """Минимальный валидный RGB PNG без внешних зависимостей."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    row = b'\x00' + bytes((90, 120, 160)) * width
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(row * height)) + chunk(b'IEND', b'')
    path.write_bytes(png)


class Bridge:
    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self.progress_events = []

    def _env(self):
        env = {
            'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
            'HOME': os.environ.get('HOME', str(Path.home())),
            'PYTHONIOENCODING': 'utf-8',
            'PYTHONDONTWRITEBYTECODE': '1',
            'QWEN_STORYBOARD_ROOT': UPSTREAM_ROOT,
            'QWEN_STORYBOARD_DATA': str(self.data_dir),
        }
        return env

    def call(self, command, params=None, expect_ok=True, timeout=180):
        request = json.dumps({'command': command, 'params': params or {}}, ensure_ascii=False)
        proc = subprocess.run([PYTHON, str(BRIDGE)], input=request, capture_output=True,
                              text=True, env=self._env(), timeout=timeout)
        events = []
        for line in proc.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                events.append(json.loads(line))
            except ValueError:
                events.append({'type': 'unparseable', 'line': line[:200]})
        results = [event for event in events if event.get('type') == 'result']
        errors = [event for event in events if event.get('type') == 'error']
        self.progress_events = [event for event in events if event.get('type') == 'progress']
        if expect_ok:
            assert proc.returncode == 0 and results, (
                f'command {command} failed: exit={proc.returncode} errors={errors} '
                f'stderr={proc.stderr[-600:]}')
            return results[-1]['data']
        assert not results and errors, (
            f'command {command} expected failure but got: {results} exit={proc.returncode}')
        return errors[-1]

    def call_raw(self, stdin_text, timeout=60):
        proc = subprocess.run([PYTHON, str(BRIDGE)], input=stdin_text, capture_output=True,
                              text=True, env=self._env(), timeout=timeout)
        return proc


def main():
    if not UPSTREAM_ROOT or not Path(UPSTREAM_ROOT).is_dir():
        print('QWEN_STORYBOARD_ROOT must point to the upstream extension directory.', file=sys.stderr)
        return 2
    if not PYTHON or not Path(PYTHON).is_file():
        print('QWEN_STORYBOARD_PYTHON must point to the python executable.', file=sys.stderr)
        return 2
    if not BRIDGE.is_file():
        print('Bridge script is missing.', file=sys.stderr)
        return 2

    with tempfile.TemporaryDirectory(prefix='storyboard-smoke-') as temporary:
        data_dir = Path(temporary) / 'data'
        bridge = Bridge(data_dir)

        print('[1] ping/status')
        ping = bridge.call('ping')
        check(ping.get('ok') is True, 'ping ok')
        status = bridge.call('status')
        check(status.get('modules', {}).get('store') and status.get('modules', {}).get('agent'),
              'upstream store/agent modules import via sys.path')
        check(status.get('libraries', {}).get('pil') is not None, 'Pillow available')

        print('[2] создание примера «The Next Stop»')
        example = bridge.call('create_board', {'source': 'example', 'title': 'The Next Stop'})
        board_id = example['boardId']
        check(len(board_id) == 32 and all(character in '0123456789abcdef' for character in board_id),
              'example boardId is 32-hex')
        check(example['title'] == 'The Next Stop', 'example title')
        check(example['source']['width'] > 0 and example['source']['height'] > 0, 'example source dimensions')
        check(bool(example['source']['sha256']), 'example source hash')

        print('[3] get_board: никакого settings/путей/секретов наружу')
        board = bridge.call('get_board', {'boardId': board_id})
        rendered = json.dumps(board, ensure_ascii=False)
        check('"settings"' not in rendered, 'no settings in response')
        check('base_url' not in rendered and 'api_key' not in rendered, 'no LLM config/keys in response')
        check(str(data_dir) not in rendered and UPSTREAM_ROOT not in rendered, 'no absolute paths in response')
        check(board['project']['title'] == 'The Next Stop', 'project title preserved')
        check(board['basisByShot'] == {}, 'no shots yet — empty basis map')

        print('[4] чистая доска без LLM + ручные шоты')
        blank = bridge.call('create_board', {'source': 'blank', 'title': 'Ручной план', 'width': 640, 'height': 352})
        blank_id = blank['boardId']
        check(blank_id != board_id, 'second board is distinct')
        added1 = bridge.call('add_shot', {'boardId': blank_id, 'shot': {
            'title': 'Появление', 'durationSeconds': 3.5, 'framing': 'wide', 'camera': 'fixed',
            'action': 'Герой входит в кадр.', 'sound': 'Городской шум.'}})
        check(added1['shotId'] == 'SH001', 'first manual shot is SH001')
        check(added1['shot']['duration_s'] == 3.5, 'duration stored')
        check(added1['shot']['width'] == 640 and added1['shot']['height'] == 352, 'canvas from board settings')
        revision_after_first = added1['revision']
        added2 = bridge.call('add_shot', {'boardId': blank_id, 'shot': {
            'durationSeconds': 2.0, 'continuationMode': 'previous_shot', 'dialogue': 'Держись' }})
        check(added2['shotId'] == 'SH002', 'second manual shot is SH002')
        check(added2['revision'] == revision_after_first + 1, 'revision bumped')
        check(added2['shot']['global_range_s'] == [3.5, 5.5], 'global timing contiguous')
        check(added2['shot']['dialogue'] == 'Держись', 'dialogue normalized')

        print('[5] правка шота и конфликт ревизий')
        edited = bridge.call('update_shot', {'boardId': blank_id, 'shotId': 'SH001',
                                             'changes': {'durationSeconds': 4.0},
                                             'expectedRevision': added2['revision']})
        check(edited['shot']['duration_s'] == 4.0, 'duration edited')
        conflict = bridge.call('update_shot', {'boardId': blank_id, 'shotId': 'SH001',
                                               'changes': {'title': 'Старая правка'},
                                               'expectedRevision': added2['revision']}, expect_ok=False)
        check(conflict['code'] == 'SB_REVISION_CONFLICT', 'stale expectedRevision -> SB_REVISION_CONFLICT')

        print('[6] кроп и редактирование ассетов (на примере)')
        asset = bridge.call('crop_asset', {'boardId': board_id, 'box': [10, 10, 200, 180],
                                           'name': 'Персонаж A', 'role': 'character',
                                           'description': 'Лицо и силуэт.'})
        asset_id = asset['asset']['id']
        check(len(asset_id) == 32, 'assetId is 32-hex')
        check(asset['asset']['box'] == [10, 10, 200, 180], 'crop box preserved')
        outside = bridge.call('crop_asset', {'boardId': board_id, 'box': [0, 0, 999999, 999999],
                                             'name': 'X', 'role': 'prop'}, expect_ok=False)
        check(outside['code'] == 'SB_REJECTED', 'crop outside source rejected')
        updated_asset = bridge.call('update_asset', {'boardId': board_id, 'assetId': asset_id,
                                                     'changes': {'description': 'Обновлено.'}})
        check(updated_asset['asset']['description'] == 'Обновлено.', 'asset description edited')
        bad_role = bridge.call('update_asset', {'boardId': board_id, 'assetId': asset_id,
                                                'changes': {'role': 'villain'}}, expect_ok=False)
        check(bad_role['code'] == 'SB_REJECTED', 'unknown role rejected')

        print('[7] import_detail_reference + select_keyframe')
        staging = data_dir / 'input' / 'staging'
        staging.mkdir(parents=True, exist_ok=True)
        detail_png = staging / f'{uuid.uuid4().hex}.png'
        make_png(detail_png, 64, 64)
        imported = bridge.call('import_detail_reference', {'boardId': blank_id,
                                       'imageFile': str(detail_png), 'name': 'Деталь', 'role': 'prop'})
        check(imported['asset']['parent_id'] == 'external_reference', 'detail reference imported')
        check(imported['asset']['origin']['mode'] == 'uploaded reference', 'import provenance recorded')
        outside_file = data_dir.parent / 'outside.png'
        make_png(outside_file, 32, 32)
        outside_import = bridge.call('import_detail_reference', {'boardId': blank_id,
                                            'imageFile': str(outside_file), 'role': 'prop'}, expect_ok=False)
        check(outside_import['code'] == 'SB_INVALID', 'import outside data dir rejected')
        bridge.call('update_shot', {'boardId': blank_id, 'shotId': 'SH001', 'changes': {
            'referenceAssetIds': [imported['asset']['id']]},
            'expectedRevision': imported['revision']})
        keyframe = bridge.call('select_keyframe', {'boardId': blank_id, 'shotId': 'SH001',
                                  'sourceAssetId': imported['asset']['id'],
                                  'selectedAssetId': imported['asset']['id']})
        check(isinstance(keyframe['revision'], int), 'select_keyframe accepted (source==selected)')

        print('[8] структурированный prompt без LLM (set_prompt + basis)')
        fresh = bridge.call('get_board', {'boardId': blank_id})
        basis_sh001 = fresh['basisByShot']['SH001']
        check(basis_sh001 is not None and len(basis_sh001) == 64, 'shot basis available from UI snapshot')
        sections = {
            'subject_definitions': 'Герой в тёмной куртке; <Picture 1> — деталь кадра из референса.',
            'summary': 'Тишина перед появлением.',
            'retention_analysis': 'Сохранить силуэт, куртку и <Picture 1>.',
            'detailed_description': '[Shot 1: 0-4 seconds] Камера неподвижна; герой входит в кадр.',
            'overall_soundscape': 'No dialogue. Дальний трафик.',
            'non_diegetic_music': 'N/A',
        }
        prompt = bridge.call('set_prompt', {'boardId': blank_id, 'shotId': 'SH001',
                                            'sections': sections, 'expectedBasis': basis_sh001})
        check(prompt['promptReady'] is True, 'prompt written and fresh')
        stale = bridge.call('set_prompt', {'boardId': blank_id, 'shotId': 'SH001', 'sections': sections,
                                           'expectedBasis': '0' * 64}, expect_ok=False)
        check(stale['code'] == 'SB_BASIS_CONFLICT', 'stale basis -> SB_BASIS_CONFLICT')
        bad_sections = dict(sections)
        bad_sections.pop('summary')
        missing_section = bridge.call('set_prompt', {'boardId': blank_id, 'shotId': 'SH001',
                                     'sections': bad_sections, 'expectedBasis': basis_sh001}, expect_ok=False)
        check(missing_section['code'] == 'SB_REJECTED', 'incomplete sections rejected')

        print('[9] save_plan и версии плана')
        extraction = {
            'project': {'title': 'Ручной план'},
            'cast': [{'name': 'Герой'}],
            'scene': {'name': 'Двор'},
            'props': [],
            'camera_audit': {'1': 'Камера неподвижна.'},
            'continuity': {},
            'shots': [{'number': 1, 'start_s': 0, 'end_s': 4, 'framing': 'wide', 'camera': 'fixed',
                       'action': 'Герой входит.', 'dialogue': '', 'sound': 'Трафик.'}],
        }
        saved = bridge.call('save_plan', {'boardId': blank_id, 'extraction': extraction,
                                          'bindings': {'1': [imported['asset']['id']]}})
        check(saved['shotCount'] == 1, 'manual plan saved with one shot')
        versions = bridge.call('list_versions', {'boardId': blank_id})
        check(isinstance(versions['revisions'], list), 'versions listed')
        bridge.call('save_plan', {'boardId': blank_id, 'extraction': extraction,
                                  'bindings': {'1': [imported['asset']['id']]}})
        versions_again = bridge.call('list_versions', {'boardId': blank_id})
        check(len(versions_again['revisions']) >= len(versions['revisions']), 'plan versions accumulate')

        print('[10] экспорт и чтение ассета')
        exported = bridge.call('export_plan', {'boardId': blank_id})
        exported_text = json.dumps(exported, ensure_ascii=False)
        check('"settings"' not in exported_text, 'export has no settings')
        check(str(data_dir) not in exported_text, 'export has no absolute paths')
        check(any(shot['id'] == 'SH001' for shot in exported['shots']), 'export contains shots')
        example_asset_read = bridge.call('read_asset', {'boardId': board_id, 'assetId': asset_id})
        import base64
        raw = base64.b64decode(example_asset_read['base64'])
        check(raw[:8] == b'\x89PNG\r\n\x1a\n', 'asset served as real PNG bytes')
        missing_asset = bridge.call('read_asset', {'boardId': board_id, 'assetId': '0' * 32}, expect_ok=False)
        check(missing_asset['code'] in {'SB_NOT_FOUND', 'SB_REJECTED'}, 'missing asset rejected')

        print('[11] несколько досок и список')
        listed = bridge.call('list_projects')
        ids = {item['boardId'] for item in listed['projects']}
        check({board_id, blank_id} <= ids, 'both boards listed')

        print('[12] LLM-операции без сервера — понятный отказ')
        # Заведомо закрытый loopback-порт: никаких реальных сервисов/LLM.
        import socket
        probe_socket = socket.socket()
        probe_socket.bind(('127.0.0.1', 0))
        dead_port = probe_socket.getsockname()[1]
        probe_socket.close()
        context = {'baseUrl': f'http://127.0.0.1:{dead_port}/v1', 'textModel': 'smoke-model',
                   'visionModel': 'smoke-model', 'apiKeyEnv': '', 'timeoutS': 5}
        probe_error = bridge.call('probe', {'context': context}, expect_ok=False, timeout=60)
        check(probe_error['code'] == 'SB_LLM_UNAVAILABLE', f'probe without server -> {probe_error["code"]}')
        analyse_error = bridge.call('analyse', {'boardId': blank_id, 'context': context},
                                    expect_ok=False, timeout=60)
        check(analyse_error['code'] == 'SB_LLM_UNAVAILABLE', f'analyse without server -> {analyse_error["code"]}')
        write_error = bridge.call('write_prompt', {'boardId': blank_id, 'shotId': 'SH001', 'context': context},
                                  expect_ok=False, timeout=60)
        check(write_error['code'] == 'SB_LLM_UNAVAILABLE', f'write without server -> {write_error["code"]}')
        bad_context = bridge.call('probe', {'context': {'baseUrl': 'http://192.0.2.1:8080/v1',
                                                         'textModel': 'm'}}, expect_ok=False)
        check(bad_context['code'] == 'SB_INVALID', 'non-loopback LLM URL rejected by bridge')

        print('[13] отказ по формату/ID/команде')
        unknown = bridge.call('deploy_board', {}, expect_ok=False)
        check(unknown['code'] == 'SB_UNKNOWN_COMMAND', 'unknown command rejected')
        bad_board = bridge.call('get_board', {'boardId': '../etc/passwd'}, expect_ok=False)
        check(bad_board['code'] == 'SB_INVALID', 'traversal boardId rejected')
        missing_board = bridge.call('get_board', {'boardId': '0' * 32}, expect_ok=False)
        check(missing_board['code'] == 'SB_NOT_FOUND', 'missing board -> SB_NOT_FOUND')
        bad_duration = bridge.call('add_shot', {'boardId': blank_id, 'shot': {'durationSeconds': 0}}, expect_ok=False)
        check(bad_duration['code'] == 'SB_INVALID', 'zero duration rejected')
        fresh_board = bridge.call('create_board', {'source': 'blank', 'title': 'Проверка режима'})
        first_shot_mode = bridge.call('add_shot', {'boardId': fresh_board['boardId'], 'shot': {
            'durationSeconds': 1, 'continuationMode': 'previous_shot'}}, expect_ok=False)
        check(first_shot_mode['code'] in {'SB_REJECTED', 'SB_INVALID'}, 'previous_shot guarded on first shot')
        bad_ref = bridge.call('add_shot', {'boardId': blank_id, 'shot': {
            'durationSeconds': 1, 'referenceAssetIds': ['nope']}}, expect_ok=False)
        check(bad_ref['code'] == 'SB_INVALID', 'unknown reference rejected')

        print('[14] протокол: невалидный JSON, отсутствующие переменные')
        proc = bridge.call_raw('не JSON')
        check(proc.returncode == 2 and 'SB_PROTOCOL' in proc.stdout, 'malformed stdin -> exit 2 SB_PROTOCOL')
        env = bridge._env()
        env.pop('QWEN_STORYBOARD_DATA')
        proc = subprocess.run([PYTHON, str(BRIDGE)], input=json.dumps({'command': 'ping'}),
                              capture_output=True, text=True, env=env, timeout=60)
        check(proc.returncode == 2 and 'SB_SETUP' in proc.stdout, 'missing data dir env -> exit 2 SB_SETUP')

        print('[15] сборка без завершённых тейков — отказ')
        assemble_error = bridge.call('assemble', {'boardId': blank_id}, expect_ok=False)
        check(assemble_error['code'] == 'SB_REJECTED', 'assemble without takes rejected')

    print(f'OK: storyboard bridge smoke — {CHECKS} проверок')
    return 0


if __name__ == '__main__':
    sys.exit(main())
