#!/usr/bin/env python3
"""тонкий локальный мост: Director API <-> upstream Storyboard Agent.

Безопасные границы (обязательные, не документация для клиента):

- Upstream-расширение импортируется из QWEN_STORYBOARD_ROOT через sys.path.
  Код upstream НЕ копируется и НЕ изменяется; PYTHONDONTWRITEBYTECODE /
  sys.dont_write_bytecode запрещают запись даже __pycache__ в upstream.
- Всё состояние лежит в QWEN_STORYBOARD_DATA (вне Git): projects/ (корень
  upstream StoryboardStore), input/ (корень input_root + staging/), index.json
  ведёт TypeScript-сторона. Мост не читает и не пишет ничего другого.
- Протокол: ОДИН JSON-запрос в stdin (до EOF), в stdout — только NDJSON:
    {"type":"progress","detail":str}        (0..n, для долгих операций)
    {"type":"result","data":obj}            (успех, ровно один)
    {"type":"error","code":str,"message":str} (отказ, ровно один)
  Коды выхода: 0 — result, 1 — error, 2 — сбой настройки/протокола.
  Диагностика (traceback, stderr upstream) — только в stderr, никогда в stdout.
- Секреты и пути: ни один ответ не содержит settings, абсолютных путей,
  owner_pid, base_url прокси, токенов. Сообщения upstream ValueError —
  это авторские UI-сообщения без путей; они режутся по длине, а из них
  вырезаются известные корневые каталоги.
- LLM-контекст (baseUrl/textModel/visionModel/apiKeyEnv/timeoutS) приходит
  только от сервера (TS-сторона) и проверяется повторно: baseUrl — строго
  loopback http://127.0.0.1[:порт][/v1], без учётных данных и query.
- Никаких HTTP-запросов, кроме штатных вызовов StoryboardAgent к
  loopback-серверу модели. ComfyUI не инициализируется, его маршруты
  (storyboard_routes) не импортируются.
"""

import base64
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import time
import traceback
import urllib.error
import uuid
from pathlib import Path

# До любых upstream-импортов: не писать байт-код в upstream-каталог.
sys.dont_write_bytecode = True

ROOT = os.environ.get('QWEN_STORYBOARD_ROOT', '')
DATA = os.environ.get('QWEN_STORYBOARD_DATA', '')

BOARD_ID_RE = re.compile(r'^[0-9a-f]{32}$')
SHOT_KEY_RE = re.compile(r'^SH[0-9]{3}$')
LOOPBACK_URL_RE = re.compile(r'^http://127\.0\.0\.1(:\d{1,5})?(/v1/?)?$')

FORBIDDEN_KEYS = {
    'settings', 'image', 'folder', 'output', 'raw_output', 'base_url',
    'owner_pid', 'owner_id', 'tela_url', 'url', 'api_key', 'api_key_env',
}

_mods = None


def emit(kind, **fields):
    line = json.dumps({'type': kind, **fields}, ensure_ascii=False, allow_nan=False)
    sys.stdout.write(line + '\n')
    sys.stdout.flush()


def fail(code, message, exit_code=1):
    emit('error', code=code, message=str(message)[:800])
    sys.exit(exit_code)


def setup():
    """Импорт upstream-модулей через sys.path; ничего не копируется."""
    global _mods
    if not ROOT or not Path(ROOT).is_dir():
        fail('SB_SETUP', 'QWEN_STORYBOARD_ROOT is not a directory.', 2)
    if not DATA or not Path(DATA).is_absolute():
        fail('SB_SETUP', 'QWEN_STORYBOARD_DATA must be an absolute path.', 2)
    root = Path(ROOT).resolve()
    sys.path.insert(0, str(root))
    try:
        import storyboard_store
        import storyboard_agent
        import storyboard_keyframes
    except Exception:
        traceback.print_exc(file=sys.stderr)
        fail('SB_SETUP', 'Upstream storyboard modules failed to import.', 2)
    data = Path(DATA).resolve()
    projects = data / 'projects'
    input_root = data / 'input'
    staging = input_root / 'staging'
    projects.mkdir(parents=True, exist_ok=True)
    input_root.mkdir(parents=True, exist_ok=True)
    staging.mkdir(parents=True, exist_ok=True)
    store = storyboard_store.StoryboardStore(projects, input_root)
    _mods = {
        'root': root, 'data': data, 'store': store, 'staging': staging,
        'store_mod': storyboard_store, 'agent_mod': storyboard_agent,
        'keyframes_mod': storyboard_keyframes,
    }
    return _mods


def check_board_id(value):
    if not isinstance(value, str) or not BOARD_ID_RE.fullmatch(value):
        fail('SB_INVALID', 'boardId must be a 32-character lowercase hex UUID.')


def check_shot_key(value):
    if not isinstance(value, str) or not SHOT_KEY_RE.fullmatch(value):
        fail('SB_INVALID', 'shotId must look like SH001 (upstream shot key).')


def contained(path, base):
    """Безопасная проверка вхождения: без симлинков-побегов и ..-трюков."""
    try:
        resolved = Path(path).resolve()
        return resolved.is_relative_to(Path(base).resolve()) and resolved.is_file()
    except (OSError, ValueError):
        return False


def scrub(text):
    """Из текстов сообщений вырезаем известные корневые каталоги."""
    result = str(text)
    for key in ('root', 'data'):
        mod = _mods.get(key)
        if mod:
            result = result.replace(str(mod), '<redacted>')
    return result[:800]


def strip_forbidden(value):
    """Рекурсивная страховка: поля settings/путей/секретов не уходят наружу."""
    if isinstance(value, dict):
        return {k: strip_forbidden(v) for k, v in value.items() if k not in FORBIDDEN_KEYS}
    if isinstance(value, list):
        return [strip_forbidden(v) for v in value]
    return value


def sanitize_project(project, store, with_basis=False):
    """Плоский, безопасный снимок проекта upstream для клиента."""
    out = copy.deepcopy(project)
    out.pop('settings', None)
    shots = []
    for shot in out.get('shots', []):
        runs = []
        selected_take_id = shot.get('selected_take_id')
        for run in shot.get('runs', []):
            runs.append({
                'runId': run.get('id'),
                'status': run.get('status'),
                'revision': run.get('revision'),
                'createdAt': run.get('created_at'),
                'completed': run.get('status') == 'completed',
                'hasOutput': bool(run.get('output')),
                # размеры и признак текущего тейка нужны
                # проводке previous_shot; пути/секреты не раскрываются.
                'width': run.get('width'),
                'height': run.get('height'),
                'selected': bool(selected_take_id) and run.get('id') == selected_take_id,
            })
        shot['runs'] = runs
        # previous_shot: наружу — только opaque assetVersionId
        # и durationS текущего тейка (current:true), и лишь когда
        # store.current_take существует, его output-файл реально есть, а basis
        # тейка совпадает с текущим (внутри current_take). Пути, хеши и
        # прочее не раскрываются.
        try:
            take = store.current_take(project['id'], shot['id'])
        except Exception:
            take = None
        if isinstance(take, dict):
            output = take.get('output')
            if isinstance(output, str) and Path(output).is_file():
                provenance = take.get('provenance')
                provenance = provenance if isinstance(provenance, dict) else {}
                asset_version_id = provenance.get('assetVersionId')
                duration_s = provenance.get('durationS')
                shot['currentTake'] = {
                    'assetVersionId': asset_version_id if isinstance(asset_version_id, str) and asset_version_id else None,
                    'durationS': duration_s if isinstance(duration_s, (int, float)) and not isinstance(duration_s, bool) else None,
                    'current': True,
                }
        shots.append(shot)
    out['shots'] = shots
    operation = out.get('operation')
    if operation:
        out['operation'] = {k: operation.get(k) for k in ('id', 'kind', 'status', 'detail', 'started_at') if operation.get(k) is not None}
    else:
        out.pop('operation', None)
    assembly = out.get('assembly')
    if assembly:
        out['assembly'] = {'shotRuns': assembly.get('shot_runs', []), 'createdAt': assembly.get('created_at')}
    basis = {}
    if with_basis:
        for shot in out['shots']:
            try:
                basis[shot['id']] = store.basis(project['id'], shot['id'])
            except Exception:
                basis[shot['id']] = None
    out = strip_forbidden(out)
    return {'project': out, 'basisByShot': basis}


def dimensions(width, height):
    if any(type(v) is not int or v < 32 or v > 4096 or v % 32 for v in (width, height)):
        raise ValueError('Canvas dimensions must be multiples of 32, between 32 and 4096.')


def seed_value(seed):
    if seed is None:
        return None
    if type(seed) is not int or seed < -1:
        raise ValueError('Seed must be an integer >= -1.')
    return seed


LLM_FAILURE_MARKERS = ('urlopen error', 'connection refused', 'connection reset', 'timed out',
                       'network is unreachable', 'no route to host', 'name or service not known',
                       'broken pipe', 'remote end closed', 'max retries exceeded')


def llm_error(error):
    """Отказ локального сервера модели → SB_LLM_UNAVAILABLE; иначе SB_REJECTED.

    LLMClient.complete_json оборачивает URLError/timeout в ValueError, поэтому
    смотрим на маркеры в сообщении; текст остаётся обезличенным (без путей).
    """
    message = str(error).lower()
    if any(marker in message for marker in LLM_FAILURE_MARKERS):
        fail('SB_LLM_UNAVAILABLE', scrub(f'Local model server is unreachable: {error}'))
    fail('SB_REJECTED', scrub(error))


def build_agent(context):
    """LLM-контекст строго от сервера; baseUrl — только loopback."""
    if not isinstance(context, dict):
        fail('SB_INVALID', 'LLM context is required for agent operations.')
    base_url = context.get('baseUrl')
    if not isinstance(base_url, str) or not LOOPBACK_URL_RE.fullmatch(base_url):
        fail('SB_INVALID', 'LLM base URL must be a loopback http://127.0.0.1 URL.')
    text_model = context.get('textModel')
    vision_model = context.get('visionModel') or text_model
    if not isinstance(text_model, str) or not text_model.strip() or not isinstance(vision_model, str) or not vision_model.strip():
        fail('SB_INVALID', 'LLM model names are required.')
    api_key_env = context.get('apiKeyEnv') or ''
    if api_key_env and not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', api_key_env):
        fail('SB_INVALID', 'apiKeyEnv must be an environment variable name.')
    timeout_s = context.get('timeoutS', 600)
    if type(timeout_s) is not int or not 1 <= timeout_s <= 3600:
        fail('SB_INVALID', 'timeoutS must be an integer number of seconds.')
    config = {
        'base_url': base_url.rstrip('/'),
        'text_model': text_model,
        'vision_model': vision_model,
        'api_key_env': api_key_env,
        'timeout_s': timeout_s,
    }
    return _mods['agent_mod'].StoryboardAgent(_mods['store'], config)


def next_shot_id(project):
    numbers = []
    for shot in project['shots']:
        match = re.fullmatch(r'SH(\d{3})', shot['id'])
        if match:
            numbers.append(int(match.group(1)))
    return f'SH{(max(numbers) + 1 if numbers else 1):03d}'


def retime_shots(project):
    clock = 0.0
    for shot in project['shots']:
        duration = float(shot['duration_s'])
        shot['global_range_s'] = [clock, clock + duration]
        clock += duration


# ——— Команды ———

def cmd_ping(_params):
    return {'ok': True}


def cmd_status(_params):
    versions = {}
    for name in ('PIL', 'numpy', 'cv2'):
        try:
            module = __import__(name)
            versions[name.lower()] = getattr(module, '__version__', 'present')
        except Exception:
            versions[name.lower()] = None
    return {
        'ok': True,
        'modules': {
            'store': True,
            'agent': True,
            'keyframes': True,
            'regions': importlib_safe('storyboard_regions'),
        },
        'libraries': versions,
        'ffmpeg': bool(shutil.which('ffmpeg')),
    }


def importlib_safe(name):
    try:
        __import__(name)
        return True
    except Exception:
        return False


def cmd_create_board(params):
    store = _mods['store']
    source = params.get('source')
    if source not in {'blank', 'example', 'image'}:
        fail('SB_INVALID', 'Board source must be blank, example or image.')
    title = params.get('title')
    if title is not None and (not isinstance(title, str) or not title.strip() or len(title) > 200):
        fail('SB_INVALID', 'Title must be a nonempty string up to 200 characters.')
    width = params.get('width', 1024 if source == 'blank' else 960)
    height = params.get('height', 576 if source == 'blank' else 544)
    try:
        dimensions(width, height)
        seed = seed_value(params.get('seed'))
    except ValueError as error:
        fail('SB_INVALID', scrub(error))
    if source == 'example':
        example = _mods['root'] / 'examples' / 'the-next-stop.png'
        if not example.is_file():
            fail('SB_REJECTED', 'The bundled example board is missing upstream.')
        path = example
        title = title or 'The Next Stop'
        width = params.get('width', 960)
        height = params.get('height', 544)
    elif source == 'image':
        image_file = params.get('imageFile')
        if not isinstance(image_file, str) or not contained(image_file, _mods['data'] / 'input'):
            fail('SB_INVALID', 'imageFile must be a staged file inside the data input library.')
        path = Path(image_file)
    else:
        try:
            from PIL import Image
        except ImportError:
            fail('SB_REJECTED', 'Pillow is required to create a blank board.', 1)
        path = _mods['staging'] / ('blank-' + uuid.uuid4().hex + '.png')
        Image.new('RGB', (width, height), (246, 246, 244)).save(path)
    settings = {'width': width, 'height': height}
    if seed is not None:
        settings['seed'] = seed
    try:
        project = store.create(path, title or '', settings)
    except ValueError as error:
        message = scrub(error)
        if path.parent == _mods['staging']:
            path.unlink(missing_ok=True)
        fail('SB_REJECTED', message)
    finally:
        if source == 'blank' and path.exists():
            path.unlink(missing_ok=True)
    source_meta = project['source']
    return {
        'boardId': project['id'],
        'title': project['title'],
        'revision': project['revision'],
        'source': {'width': source_meta['width'], 'height': source_meta['height'], 'sha256': source_meta['sha256']},
    }


def cmd_get_board(params):
    check_board_id(params.get('boardId'))
    try:
        project = _mods['store'].get(params['boardId'])
    except ValueError:
        fail('SB_NOT_FOUND', 'Storyboard board is missing.')
    return sanitize_project(project, _mods['store'], with_basis=True)


def cmd_list_projects(_params):
    root = _mods['data'] / 'projects'
    result = []
    for path in sorted(root.glob('*/project.json')):
        try:
            project = json.loads(path.read_text(encoding='utf-8'))
        except (ValueError, OSError):
            continue
        result.append({
            'boardId': project['id'],
            'title': project.get('title', ''),
            'revision': project.get('revision', 0),
            'updatedAt': project.get('updated_at'),
            'shotCount': len(project.get('shots', [])),
            'source': {'width': project.get('source', {}).get('width'), 'height': project.get('source', {}).get('height')},
        })
    return {'projects': sorted(result, key=lambda item: item['updatedAt'] or 0, reverse=True)}


def cmd_update_board(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    changes = params.get('changes')
    if not isinstance(changes, dict) or set(changes) - {'title', 'width', 'height', 'seed'}:
        fail('SB_INVALID', 'Board edits allow only title, width, height and seed.')
    expected = params.get('expectedRevision')
    if expected is not None and (type(expected) is not int or expected < 1):
        fail('SB_INVALID', 'expectedRevision must be a positive integer.')

    def apply(project):
        if 'title' in changes:
            title = changes['title']
            if not isinstance(title, str) or not title.strip() or len(title) > 200:
                raise ValueError('Title must be a nonempty string up to 200 characters.')
            project['title'] = title.strip()
        settings = project.setdefault('settings', {})
        for key in ('width', 'height'):
            if key in changes:
                settings[key] = changes[key]
        if 'seed' in changes:
            value = seed_value(changes['seed'])
            if value is None:
                settings.pop('seed', None)
            else:
                settings['seed'] = value
        if 'width' in changes or 'height' in changes:
            dimensions(settings.get('width', 1024), settings.get('height', 576))

    try:
        project = store.mutate(params['boardId'], apply, expected)
    except ValueError as error:
        message = scrub(error)
        if 'revision changed' in message.lower():
            fail('SB_REVISION_CONFLICT', message)
        fail('SB_REJECTED', message)
    return sanitize_project(project, store, with_basis=True)


def cmd_add_shot(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    shot = params.get('shot')
    if not isinstance(shot, dict):
        fail('SB_INVALID', 'A manual shot object is required.')
    allowed = {'title', 'durationSeconds', 'width', 'height', 'framing', 'camera', 'action',
               'dialogue', 'sound', 'startState', 'endState', 'continuationMode', 'referenceAssetIds'}
    if set(shot) - allowed:
        fail('SB_INVALID', 'Unknown manual shot field.')
    duration = shot.get('durationSeconds')
    if type(duration) not in (int, float) or not duration > 0 or duration > 120:
        fail('SB_INVALID', 'Shot duration must be a positive number up to 120 seconds.')
    try:
        project = store.get(params['boardId'])
    except ValueError:
        fail('SB_NOT_FOUND', 'Storyboard board is missing.')
    settings = project.get('settings', {})
    width = shot.get('width', settings.get('width', 1024))
    height = shot.get('height', settings.get('height', 576))
    try:
        dimensions(width, height)
    except ValueError as error:
        fail('SB_INVALID', scrub(error))
    asset_ids = {asset['id'] for asset in project['assets']}
    refs = shot.get('referenceAssetIds', [])
    if not isinstance(refs, list) or len(refs) > 9 or len(set(refs)) != len(refs) or any(ref not in asset_ids for ref in refs):
        fail('SB_INVALID', 'Reference selection must be up to nine distinct existing assets.')
    mode = shot.get('continuationMode', 'none')
    if mode not in {'none', 'external_workflow', 'previous_shot'}:
        fail('SB_INVALID', 'Select a supported continuation mode.')
    cast_names = [str(item.get('name', '')) for item in project.get('extraction', {}).get('cast', []) if isinstance(item, dict)]
    try:
        dialogue = _mods['store_mod'].normalize_dialogue(shot.get('dialogue', ''), cast_names)
    except ValueError as error:
        fail('SB_INVALID', scrub(error))
    expected = params.get('expectedRevision')
    if expected is not None and (type(expected) is not int or expected < 1):
        fail('SB_INVALID', 'expectedRevision must be a positive integer.')

    def apply(current):
        if not current['shots'] and mode == 'previous_shot':
            raise ValueError('The first shot has no previous shot to continue.')
        shot_id = next_shot_id(current)
        current['shots'].append({
            'id': shot_id,
            'title': str(shot.get('title') or f'Shot {len(current["shots"]) + 1:02d}'),
            'revision': 1,
            'global_range_s': [0.0, float(duration)],
            'duration_s': float(duration),
            'width': width,
            'height': height,
            'framing': str(shot.get('framing', '')),
            'camera': str(shot.get('camera', '')),
            'action': str(shot.get('action', '')),
            'dialogue': dialogue,
            'sound': str(shot.get('sound', '')),
            'start_state': str(shot.get('startState', '')),
            'end_state': str(shot.get('endState', '')),
            'reference_asset_ids': list(refs),
            'continuation': {'mode': mode},
            'prompt': None,
            'runs': [],
        })
        retime_shots(current)

    try:
        project = store.mutate(params['boardId'], apply, expected)
    except ValueError as error:
        message = scrub(error)
        if 'revision changed' in message.lower():
            fail('SB_REVISION_CONFLICT', message)
        fail('SB_REJECTED', message)
    created = project['shots'][-1]
    return {'shotId': created['id'], 'shot': copy.deepcopy(created), 'revision': project['revision']}


def cmd_update_shot(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    check_shot_key(params.get('shotId'))
    changes = params.get('changes')
    if not isinstance(changes, dict):
        fail('SB_INVALID', 'A changes object is required.')
    rename = {'durationSeconds': 'duration_s', 'startState': 'start_state', 'endState': 'end_state',
              'referenceAssetIds': 'reference_asset_ids'}
    mapped = {}
    for key, value in changes.items():
        if key == 'continuationMode':
            if value not in {'none', 'external_workflow', 'previous_shot'}:
                fail('SB_INVALID', 'Select a supported continuation mode.')
            mapped['continuation'] = {'mode': value}
            continue
        if key not in {'title', 'durationSeconds', 'width', 'height', 'framing', 'camera', 'action',
                       'dialogue', 'sound', 'startState', 'endState', 'referenceAssetIds'}:
            fail('SB_INVALID', 'Unknown shot edit field.')
        mapped[rename.get(key, key)] = value
    expected = params.get('expectedRevision')
    if expected is not None and (type(expected) is not int or expected < 1):
        fail('SB_INVALID', 'expectedRevision must be a positive integer.')
    try:
        project = store.get(params['boardId'])
    except ValueError:
        fail('SB_NOT_FOUND', 'Storyboard board is missing.')
    try:
        shot = store.find_shot(project, params['shotId'])
    except (ValueError, StopIteration):
        fail('SB_NOT_FOUND', 'Selected storyboard shot is missing.')
    if not shot.get('reference_asset_ids') and 'reference_asset_ids' not in mapped:
        # «Чистый» ручной шот без референсов: upstream update_shot требует
        # 1–9 референсов на ЛЮБУЮ правку, поэтому такие шоты правятся через
        # mutate с эквивалентной семантикой: конфликт ревизии, bump revision
        # шота, инвалидация промпта при длительности/размерах, пересчёт тайма.
        try:
            project = _manual_update_shot(store, params['boardId'], shot, mapped, expected)
        except ValueError as error:
            message = scrub(error)
            if 'revision changed' in message.lower():
                fail('SB_REVISION_CONFLICT', message)
            fail('SB_REJECTED', message)
        updated = store.find_shot(project, params['shotId'])
        return {'shotId': updated['id'], 'shot': copy.deepcopy(updated), 'revision': project['revision']}
    try:
        project = store.update_shot(params['boardId'], params['shotId'], mapped, expected)
    except ValueError as error:
        message = scrub(error)
        if 'revision changed' in message.lower():
            fail('SB_REVISION_CONFLICT', message)
        if 'missing' in message.lower():
            fail('SB_NOT_FOUND', message)
        fail('SB_REJECTED', message)
    shot = store.find_shot(project, params['shotId'])
    return {'shotId': shot['id'], 'shot': copy.deepcopy(shot), 'revision': project['revision']}


def _manual_update_shot(store, board_id, shot, changes, expected_revision):
    """Правка ручного шота без референсов (см. комментарий в cmd_update_shot)."""
    allowed_text = {'framing', 'camera', 'action', 'sound'}
    cast_names = []
    try:
        current = store.get(board_id)
        cast_names = [str(item.get('name', '')) for item in current.get('extraction', {}).get('cast', []) if isinstance(item, dict)]
    except ValueError:
        pass

    def apply(project):
        target = store.find_shot(project, shot['id'])
        for key, value in changes.items():
            if key == 'title':
                if not isinstance(value, str) or not value.strip() or len(value) > 200:
                    raise ValueError('Title must be a nonempty string up to 200 characters.')
                target['title'] = value.strip()
            elif key == 'duration_s':
                if type(value) not in (int, float) or not value > 0 or value > 120:
                    raise ValueError('Duration must be a positive number up to 120 seconds.')
                target['duration_s'] = float(value)
            elif key in ('width', 'height'):
                if type(value) is not int or not 32 <= value <= 4096 or value % 32:
                    raise ValueError('Width and height must be a multiple of 32, from 32 to 4096.')
                target[key] = value
            elif key in allowed_text:
                if not isinstance(value, str) or len(value) > 2000:
                    raise ValueError(f'{key} must be a string up to 2000 characters.')
                target[key] = value
            elif key == 'dialogue':
                target['dialogue'] = _mods['store_mod'].normalize_dialogue(value, cast_names)
            elif key in ('start_state', 'end_state'):
                if not isinstance(value, str):
                    raise ValueError(f'{key} must be a string.')
                target[key] = value
            elif key == 'continuation':
                mode = value.get('mode') if isinstance(value, dict) else None
                if mode not in {'none', 'external_workflow', 'previous_shot'}:
                    raise ValueError('Select a supported continuation mode.')
                is_first = project['shots'][0]['id'] == target['id']
                if mode == 'previous_shot' and is_first:
                    raise ValueError('The first shot has no previous shot to continue.')
                target['continuation'] = {'mode': mode}
        if {'duration_s', 'width', 'height'} & set(changes):
            target['prompt'] = None
        target['revision'] = int(target.get('revision', 1)) + 1
        retime_shots(project)

    return store.mutate(board_id, apply, expected_revision)


def cmd_set_prompt(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    check_shot_key(params.get('shotId'))
    sections = params.get('sections')
    basis = params.get('expectedBasis')
    if not isinstance(sections, dict):
        fail('SB_INVALID', 'Prompt sections must be an object with exactly six fields.')
    if not isinstance(basis, str) or not re.fullmatch(r'[0-9a-f]{64}', basis):
        fail('SB_INVALID', 'expectedBasis must be the 64-hex shot basis from the current board.')
    try:
        project = store.set_prompt(params['boardId'], params['shotId'], sections, basis)
    except ValueError as error:
        message = scrub(error)
        if 'Shot changed while writing' in message:
            fail('SB_BASIS_CONFLICT', message)
        if 'missing' in message.lower():
            fail('SB_NOT_FOUND', message)
        fail('SB_REJECTED', message)
    shot = store.find_shot(project, params['shotId'])
    return {'shotId': shot['id'], 'basis': basis, 'revision': project['revision'],
            'promptReady': bool(shot.get('prompt')) and shot['prompt']['basis'] == store.basis(params['boardId'], params['shotId'])}


def cmd_save_plan(params):
    """Ручное сохранение структурированного плана (версии плана + привязки)."""
    store = _mods['store']
    check_board_id(params.get('boardId'))
    extraction = params.get('extraction')
    bindings = params.get('bindings')
    if not isinstance(extraction, dict) or not isinstance(bindings, dict):
        fail('SB_INVALID', 'extraction and bindings objects are required.')
    try:
        project = store.save_plan(params['boardId'], extraction, bindings)
    except ValueError as error:
        fail('SB_REJECTED', scrub(error))
    return {'revision': project['revision'], 'shotCount': len(project['shots'])}


def cmd_crop_asset(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    box = params.get('box')
    region_id = params.get('regionId')
    if region_id:
        try:
            project = store.get(params['boardId'])
        except ValueError:
            fail('SB_NOT_FOUND', 'Storyboard board is missing.')
        region = next((r for r in project.get('regions', []) if r.get('id') == region_id), None)
        if region is None:
            fail('SB_REJECTED', 'Unknown photo region.')
        box = region['box']
    role = params.get('role')
    name = params.get('name')
    if role not in {'character', 'scene', 'prop', 'shot'}:
        fail('SB_INVALID', 'Unknown asset role.')
    if not isinstance(name, str) or not name.strip() or len(name) > 200:
        fail('SB_INVALID', 'Asset name must be a nonempty string up to 200 characters.')
    try:
        asset = store.crop(params['boardId'], box, name.strip(), role)
        if params.get('description'):
            store.update_asset(params['boardId'], asset['id'], {'description': str(params['description'])[:2000]})
        project = store.get(params['boardId'])
    except ValueError as error:
        fail('SB_REJECTED', scrub(error))
    asset = next(a for a in project['assets'] if a['id'] == asset['id'])
    return {'asset': strip_forbidden(copy.deepcopy(asset)), 'revision': project['revision']}


def cmd_update_asset(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    asset_id = params.get('assetId')
    if not isinstance(asset_id, str) or not re.fullmatch(r'[0-9a-f]{32}', asset_id):
        fail('SB_INVALID', 'assetId must be a 32-character hex UUID.')
    changes = params.get('changes')
    if not isinstance(changes, dict):
        fail('SB_INVALID', 'A changes object is required.')
    rename = {'characterName': 'character_name', 'referenceKind': 'reference_kind'}
    mapped = {}
    for key, value in changes.items():
        if key not in {'name', 'role', 'description', 'characterName', 'referenceKind', 'views'}:
            fail('SB_INVALID', 'Unknown asset edit field.')
        mapped[rename.get(key, key)] = value
    try:
        project = store.update_asset(params['boardId'], asset_id, mapped)
    except ValueError as error:
        message = scrub(error)
        if 'missing' in message.lower():
            fail('SB_NOT_FOUND', message)
        fail('SB_REJECTED', message)
    asset = next((a for a in project['assets'] if a['id'] == asset_id), None)
    return {'asset': strip_forbidden(copy.deepcopy(asset)) if asset else None, 'revision': project['revision']}


def cmd_import_detail_reference(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    image_file = params.get('imageFile')
    if not isinstance(image_file, str) or not contained(image_file, _mods['data'] / 'input'):
        fail('SB_INVALID', 'imageFile must be a staged file inside the data input library.')
    role = params.get('role')
    if role not in {'character', 'scene', 'prop', 'shot'}:
        fail('SB_INVALID', 'Choose a valid reference role.')
    name = params.get('name')
    if name is not None and (not isinstance(name, str) or not name.strip() or len(name) > 200):
        fail('SB_INVALID', 'Reference name must be a nonempty string up to 200 characters.')
    try:
        asset = _mods['keyframes_mod'].import_detail_reference(
            store, params['boardId'], Path(image_file), name or '', role)
        project = store.get(params['boardId'])
    except ValueError as error:
        fail('SB_REJECTED', scrub(error))
    return {'asset': strip_forbidden(copy.deepcopy(asset)), 'revision': project['revision']}


def cmd_select_keyframe(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    check_shot_key(params.get('shotId'))
    source = params.get('sourceAssetId')
    selected = params.get('selectedAssetId')
    for value in (source, selected):
        if not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{32}', value):
            fail('SB_INVALID', 'Asset IDs must be 32-character hex UUIDs.')
    expected = params.get('expectedRevision')
    if expected is not None and (type(expected) is not int or expected < 1):
        fail('SB_INVALID', 'expectedRevision must be a positive integer.')
    try:
        project = _mods['keyframes_mod'].select_keyframe(store, params['boardId'], params['shotId'], source, selected, expected)
    except ValueError as error:
        message = scrub(error)
        if 'revision changed' in message.lower():
            fail('SB_REVISION_CONFLICT', message)
        if 'missing' in message.lower():
            fail('SB_NOT_FOUND', message)
        fail('SB_REJECTED', message)
    return {'revision': project['revision']}


def cmd_read_asset(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    asset_id = params.get('assetId')
    # Единственное специальное имя — «source»: исходное изображение доски.
    # Upstream StoryboardStore.asset_path уже разрешает его внутри хранилища
    # (запись project['source']); любая другая валидация идентификаторов не
    # ослабляется: всё остальное — строго 32-символьный hex.
    if not isinstance(asset_id, str) or (asset_id != 'source' and not re.fullmatch(r'[0-9a-f]{32}', asset_id)):
        fail('SB_INVALID', 'assetId must be a 32-character hex UUID or the literal name "source".')
    try:
        path = store.asset_path(params['boardId'], asset_id)
    except ValueError as error:
        message = scrub(error)
        if 'missing' in message.lower():
            fail('SB_NOT_FOUND', message)
        fail('SB_REJECTED', message)
    data = path.read_bytes()
    if len(data) > 64 * 1024 * 1024:
        fail('SB_REJECTED', 'Asset is too large to serve.')
    return {'contentType': 'image/png', 'base64': base64.b64encode(data).decode('ascii'), 'bytes': len(data)}


def cmd_probe(params):
    agent = build_agent(params.get('context'))
    try:
        return agent.probe()
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as error:
        fail('SB_LLM_UNAVAILABLE', scrub(f'Local model server is unreachable: {error}'), 1)
    except ValueError as error:
        llm_error(error)


def cmd_analyse(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    agent = build_agent(params.get('context'))

    def progress(detail):
        emit('progress', detail=str(detail)[:300])

    try:
        project = agent.analyse(params['boardId'], progress)
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as error:
        fail('SB_LLM_UNAVAILABLE', scrub(f'Local model server is unreachable: {error}'))
    except ValueError as error:
        llm_error(error)
    return sanitize_project(project, store, with_basis=True)


def cmd_write_prompt(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    check_shot_key(params.get('shotId'))
    agent = build_agent(params.get('context'))

    def progress(detail):
        emit('progress', detail=str(detail)[:300])

    try:
        result = agent.write(params['boardId'], params['shotId'], progress)
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as error:
        fail('SB_LLM_UNAVAILABLE', scrub(f'Local model server is unreachable: {error}'))
    except ValueError as error:
        llm_error(error)
    sections = (result or {}).get('value')
    return {'shotId': params['shotId'], 'sections': sections, 'basis': store.basis(params['boardId'], params['shotId'])}


def cmd_list_versions(params):
    check_board_id(params.get('boardId'))
    folder = _mods['store'].folder(params['boardId']) / 'versions'
    revisions = []
    if folder.is_dir():
        for path in folder.glob('plan-*.json'):
            match = re.fullmatch(r'plan-(\d+)\.json', path.name)
            if match:
                revisions.append(int(match.group(1)))
    return {'revisions': sorted(revisions)}


def cmd_export_plan(params):
    check_board_id(params.get('boardId'))
    try:
        project = _mods['store'].get(params['boardId'])
    except ValueError:
        fail('SB_NOT_FOUND', 'Storyboard board is missing.')
    shots = []
    for shot in project['shots']:
        shots.append({key: shot[key] for key in ('id', 'title', 'duration_s', 'width', 'height',
                                                 'framing', 'camera', 'action', 'dialogue', 'sound',
                                                 'start_state', 'end_state', 'reference_asset_ids',
                                                 'continuation', 'global_range_s') if key in shot})
        if shot.get('prompt'):
            shots[-1]['prompt'] = copy.deepcopy(shot['prompt'])
    assets = [strip_forbidden(copy.deepcopy(asset)) for asset in project['assets']]
    return {'title': project.get('title', ''), 'revision': project['revision'],
            'extraction': copy.deepcopy(project.get('extraction', {})),
            'regions': copy.deepcopy(project.get('regions', [])),
            'shots': shots, 'assets': assets}


def cmd_assemble(params):
    store = _mods['store']
    check_board_id(params.get('boardId'))
    project = store.get(params['boardId'])
    shot_ids = params.get('shotIds')
    if shot_ids is not None:
        if not isinstance(shot_ids, list) or not shot_ids or any(not SHOT_KEY_RE.fullmatch(sid) for sid in shot_ids):
            fail('SB_INVALID', 'shotIds must be a nonempty list of SHnnn keys.')
        shots = [store.find_shot(project, sid) for sid in shot_ids]
        if len(set(shot_ids)) != len(shot_ids):
            fail('SB_INVALID', 'Duplicate shot in assembly selection.')
    else:
        shots = project['shots']
    if not shots:
        fail('SB_REJECTED', 'There are no shots to assemble.')
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        fail('SB_FFMPEG_MISSING', 'ffmpeg is required to assemble the film locally.')
    inputs = []
    for shot in shots:
        take = store.current_take(params['boardId'], shot['id'])
        if take is None:
            fail('SB_REJECTED', f'Shot {shot["id"]} has no completed current take; write a current prompt and generate first.')
        output = Path(take['output'])
        if not output.resolve().is_relative_to(store.folder(params['boardId']).resolve()) or not output.is_file():
            fail('SB_REJECTED', f'Take output for shot {shot["id"]} is missing or outside the board.')
        inputs.append({'shotId': shot['id'], 'runId': take['id'], 'path': output,
                       'sha256': _mods['store_mod'].file_hash(output),
                       'width': take.get('width'), 'height': take.get('height')})
    sizes = {(item['width'], item['height']) for item in inputs}
    if len(sizes) != 1:
        fail('SB_REJECTED', 'Shot canvas sizes must match for assembly.')
    assembly_folder = store.folder(params['boardId']) / 'assembly' / uuid.uuid4().hex
    assembly_folder.mkdir(parents=True)
    listing = assembly_folder / 'clips.txt'
    listing.write_text('\n'.join("file '" + str(item['path']).replace('\\', '/').replace("'", "'\\''") + "'" for item in inputs), encoding='utf-8')
    output = assembly_folder / 'film.mp4'
    command = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0',
               '-i', str(listing), '-c', 'copy', '-movflags', '+faststart', str(output)]
    try:
        completed = subprocess.run(command, check=True, capture_output=True, text=True, timeout=600)
    except subprocess.CalledProcessError as error:
        detail = scrub((error.stderr or '')[-1500:])
        fail('SB_REJECTED', f'Local ffmpeg assembly failed: {detail}')
    except subprocess.TimeoutError:
        fail('SB_TIMEOUT', 'Local ffmpeg assembly timed out.')
    film_sha = _mods['store_mod'].file_hash(output)
    provenance = {
        'createdAt': time.time(),
        'boardId': params['boardId'],
        'revision': project['revision'],
        'inputs': [{'shotId': item['shotId'], 'runId': item['runId'], 'sha256': item['sha256'],
                    'width': item['width'], 'height': item['height']} for item in inputs],
        'command': [part.replace(str(_mods['data']), '<data>') for part in command],
        'filmSha256': film_sha,
    }
    (assembly_folder / 'provenance.json').write_text(json.dumps(provenance, ensure_ascii=False, indent=2), encoding='utf-8')
    store.mutate(params['boardId'],
                 lambda current: current.update(assembly={'output': str(output), 'shot_runs': [item['runId'] for item in inputs],
                                                          'created_at': provenance['createdAt']}),
                 bump=False)
    return {'assemblyId': assembly_folder.name, 'filmSha256': film_sha,
            'sizeBytes': output.stat().st_size, 'inputs': provenance['inputs']}


def cmd_import_take(params):
    """обратный путь: готовый ролик → настоящий current_take.

    Байты приходят из staging-каталога данных (сервер уже сверил CAS-хеш и
    провёл локальный ffprobe). Мост — единственная сторона, пишущая в каталог
    доски: файл переносится в runs/<runId>/clip.mp4, регистрируется завершённый
    тейк с basis upstream, sha256 и provenance; selected_take_id обновляется.
    Дедупликация: повтор того же файла переиспользуется, только если basis
    совпал с текущим и тейк остаётся текущим выбором; иначе — новый текущий.
    """
    store = _mods['store']
    check_board_id(params.get('boardId'))
    check_shot_key(params.get('shotId'))
    source = params.get('sourceFile')
    if not isinstance(source, str) or not contained(source, _mods['data'] / 'input'):
        fail('SB_INVALID', 'sourceFile must be inside the storyboard input staging directory.')
    sha = params.get('sha256')
    if not isinstance(sha, str) or not re.fullmatch(r'[0-9a-f]{64}', sha):
        fail('SB_INVALID', 'sha256 must be a 64-character lowercase hex.')
    width = params.get('width')
    height = params.get('height')
    if any(type(v) is not int or v < 32 or v > 8192 for v in (width, height)):
        fail('SB_INVALID', 'Video dimensions must be integers between 32 and 8192.')
    duration_s = params.get('durationS')
    if not isinstance(duration_s, (int, float)) or not 0 < duration_s <= 3600:
        fail('SB_INVALID', 'Video duration must be positive and within one hour.')
    try:
        project = store.get(params['boardId'])
        shot = store.find_shot(project, params['shotId'])
    except ValueError as error:
        fail('SB_NOT_FOUND', scrub(error))
    try:
        basis = store.render_basis(params['boardId'], params['shotId'])
    except Exception as error:
        fail('SB_REJECTED', scrub(error))
    # Дедупликация: переиспользуем существующий тейк лишь если basis совпал с
    # текущим И этот тейк — текущий выбор (selected_take_id). После правки
    # промпта/ссылок или если выбран другой тейк — регистрируем новый текущий.
    selected_id = shot.get('selected_take_id')
    for run in shot.get('runs', []):
        if (run.get('status') == 'completed' and run.get('sha256') == sha
                and run.get('basis') == basis and run.get('id') == selected_id):
            return {'shotId': params['shotId'], 'runId': run.get('id'), 'replayed': True,
                    'width': run.get('width'), 'height': run.get('height')}
    run_id = uuid.uuid4().hex
    folder = store.folder(params['boardId']) / 'runs' / run_id
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / 'clip.mp4'
    try:
        shutil.move(source, str(target))
    except (OSError, shutil.Error):
        fail('SB_REJECTED', 'Cannot move the staged video into the board catalog.')
    if _mods['store_mod'].file_hash(target) != sha:
        unlinkQuiet(target)
        fail('SB_REJECTED', 'Video bytes changed during staging; import again.')
    record = {
        'id': run_id, 'status': 'completed', 'basis': basis, 'output': str(target),
        'width': width, 'height': height, 'sha256': sha,
        'created_at': time.time(), 'completed_at': time.time(),
        'origin': 'import',
        'provenance': {
            'source': 'director-asset-import',
            'assetVersionId': params.get('assetVersionId'),
            'projectId': params.get('projectId'),
            'durationS': duration_s,
            'hasAudio': bool(params.get('hasAudio')),
            'importedAt': time.time(),
        },
    }

    def apply(current):
        current_shot = store.find_shot(current, params['shotId'])
        current_shot.setdefault('runs', []).append(dict(record))
        current_shot['selected_take_id'] = run_id

    store.mutate(params['boardId'], apply, bump=False)
    return {'shotId': params['shotId'], 'runId': run_id, 'replayed': False,
            'width': width, 'height': height, 'basis': basis}


def unlinkQuiet(path):
    try:
        Path(path).unlink()
    except OSError:
        pass


COMMANDS = {
    'ping': cmd_ping,
    'status': cmd_status,
    'create_board': cmd_create_board,
    'get_board': cmd_get_board,
    'list_projects': cmd_list_projects,
    'update_board': cmd_update_board,
    'add_shot': cmd_add_shot,
    'update_shot': cmd_update_shot,
    'set_prompt': cmd_set_prompt,
    'save_plan': cmd_save_plan,
    'crop_asset': cmd_crop_asset,
    'update_asset': cmd_update_asset,
    'import_detail_reference': cmd_import_detail_reference,
    'select_keyframe': cmd_select_keyframe,
    'read_asset': cmd_read_asset,
    'probe': cmd_probe,
    'analyse': cmd_analyse,
    'write_prompt': cmd_write_prompt,
    'list_versions': cmd_list_versions,
    'export_plan': cmd_export_plan,
    'assemble': cmd_assemble,
    'import_take': cmd_import_take,
}


def main():
    try:
        raw = sys.stdin.read()
    except OSError:
        fail('SB_PROTOCOL', 'Cannot read the request from stdin.', 2)
    try:
        request = json.loads(raw)
    except ValueError:
        fail('SB_PROTOCOL', 'Request body is not valid JSON.', 2)
    if not isinstance(request, dict) or not isinstance(request.get('command'), str):
        fail('SB_PROTOCOL', 'Request must be a JSON object with a command string.', 2)
    command = request['command']
    if command not in COMMANDS:
        fail('SB_UNKNOWN_COMMAND', f'Unknown bridge command: {command[:80]}')
    params = request.get('params')
    if params is not None and not isinstance(params, dict):
        fail('SB_PROTOCOL', 'Params must be a JSON object.')
    try:
        setup()
    except SystemExit:
        raise
    try:
        data = COMMANDS[command](params or {})
    except SystemExit:
        raise
    except Exception:
        traceback.print_exc(file=sys.stderr)
        fail('SB_INTERNAL', 'Unexpected adapter failure; see local logs.')
    emit('result', data=strip_forbidden(data))
    sys.exit(0)


if __name__ == '__main__':
    main()
