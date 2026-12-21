#!/usr/bin/env python3
"""Автономный регресс РЕАЛЬНОЙ функции cmd_import_take (scripts/storyboard_bridge.py).

В отличие от scripts/smoke_storyboard_bridge.py (настоящий upstream через
QWEN_STORYBOARD_ROOT и подпроцесс моста), этот дым полностью автономен:

- мост импортируется СТАНДАРТНЫМ importlib (spec_from_file_location) и
  вызывается напрямую РЕАЛЬНАЯ cmd_import_take; она не подменяется и не
  мок-ается;
- имитируется только внешняя граница: в _mods внедряется простое временное
  фейковое хранилище StoryboardStore (проекты — *.json на диске внутри
  отдельного tempfile), фейковый store_mod.file_hash, вычисляющий sha256
  РЕАЛЬНЫХ синтетических байтов, и ключи root/data;
- никаких upstream-модулей (Pillow/ComfyUI/сеть/БД/GPU/ffmpeg): setup() моста
  не вызывается, QWEN_STORYBOARD_ROOT не нужен;
- все записи только внутри OWN tempfile.TemporaryDirectory, который целиком
  удаляется; файлы/данные пользователя не читаются.

ВАЖНО: фейковое хранилище НЕ подтверждает поведение настоящего upstream
StoryboardStore — оно проверяет только логику самого моста (дедупликация,
происхождение тейка, отказы по границам, выбор selected_take_id, очистка)
против простого контрактно-совместимого хранилища.

Покрыто: счастливый импорт (файл в каталоге доски, sha/provenance,
selected_take_id), replay при том же sha+basis+selected (без дублей),
новый basis и другой выбранный тейк (новый тейк), невалидные boardId/shotId,
путь/симлинк за пределом input, неверный sha (формат и байты), размеры и
длительность, очистка после sha-несовпадения, исключение в store.mutate
(код его не перехватывает — проброс наружу фиксируется честно).
"""

import contextlib
import hashlib
import importlib.util
import io
import json
import sys
import tempfile
import uuid
from pathlib import Path

BRIDGE_PATH = Path(__file__).resolve().parent / 'storyboard_bridge.py'
CHECKS = 0

# Синтетические байты «видео»: реальные данные для честного sha256, без ffmpeg.
PAYLOAD_A = b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41' + b'smoke-take-A' * 128
PAYLOAD_B = b'\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41' + b'smoke-take-B' * 128
SHA_A = hashlib.sha256(PAYLOAD_A).hexdigest()
SHA_B = hashlib.sha256(PAYLOAD_B).hexdigest()


def check(condition, label):
    global CHECKS
    CHECKS += 1
    if not condition:
        raise AssertionError(f'FAILED: {label}')
    print(f'  ok: {label}')


def skip(label):
    print(f'  skip: {label}')


class FakeStoryboardStore:
    """Простое временное хранилище ВМЕСТО upstream StoryboardStore.

    Контрактно совместимо с тем, что использует мост (folder/get/find_shot/
    render_basis/mutate) + точки инъекции отказов. Это НЕ настоящая реализация
    upstream: фейк ничего не подтверждает про поведение upstream.
    """

    def __init__(self, projects_dir):
        self.projects_dir = Path(projects_dir)
        self.fail_basis = set()       # (board_id, shot_id) -> RuntimeError
        self.fail_mutate = {}         # board_id -> исключение

    def folder(self, board_id):
        return self.projects_dir / board_id

    def _path(self, board_id):
        return self.folder(board_id) / 'project.json'

    def get(self, board_id):
        path = self._path(board_id)
        if not path.is_file():
            raise ValueError('Storyboard board is missing.')
        return json.loads(path.read_text(encoding='utf-8'))

    def save(self, project):
        self._path(project['id']).write_text(json.dumps(project, ensure_ascii=False), encoding='utf-8')

    def create(self, board_id, shot_ids, title='Тестовая доска'):
        shots = []
        for index, shot_id in enumerate(shot_ids, 1):
            shots.append({'id': shot_id, 'title': f'Шот {shot_id}', 'revision': 1,
                          'duration_s': 3.0 + index, 'width': 640, 'height': 352,
                          'framing': '', 'camera': '', 'action': '', 'dialogue': '',
                          'sound': '', 'start_state': '', 'end_state': '',
                          'reference_asset_ids': [], 'continuation': {'mode': 'none'},
                          'prompt': None, 'global_range_s': [0.0, 3.0 + index],
                          'runs': [], 'selected_take_id': None})
        self.folder(board_id).mkdir(parents=True, exist_ok=True)
        project = {'id': board_id, 'title': title, 'revision': 1,
                   'settings': {'width': 640, 'height': 352},
                   'source': {'width': 640, 'height': 352, 'sha256': '0' * 64},
                   'extraction': {'cast': []}, 'regions': [], 'assets': [], 'shots': shots}
        self.save(project)
        return project

    def find_shot(self, project, shot_id):
        for shot in project.get('shots', []):
            if shot.get('id') == shot_id:
                return shot
        raise ValueError(f'Shot {shot_id} missing.')

    def render_basis(self, board_id, shot_id):
        if (board_id, shot_id) in self.fail_basis:
            # путь внутри сообщения — чтобы проверить вырезание каталогов (scrub)
            raise RuntimeError(f'basis boom (fake): {self.projects_dir}')
        project = self.get(board_id)
        shot = self.find_shot(project, shot_id)
        stable = {key: value for key, value in shot.items()
                  if key not in ('runs', 'selected_take_id')}
        return hashlib.sha256(json.dumps(stable, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()

    def mutate(self, board_id, fn, expected_revision=None, bump=True):
        if board_id in self.fail_mutate:
            raise self.fail_mutate[board_id]
        project = self.get(board_id)
        if expected_revision is not None and project.get('revision') != expected_revision:
            raise ValueError('Revision changed.')
        fn(project)
        if bump:
            project['revision'] = int(project.get('revision', 1)) + 1
        self.save(project)
        return project


class FakeStoreMod:
    """Замена upstream-модуля storyboard_store: честный sha256 реальных байтов."""

    @staticmethod
    def file_hash(path):
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def import_bridge():
    """Стандартный importlib; байт-код не пишем (как требует сам мост)."""
    previous = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec = importlib.util.spec_from_file_location('storyboard_bridge_under_test', BRIDGE_PATH)
        if spec is None or spec.loader is None:
            raise RuntimeError(f'cannot load {BRIDGE_PATH}')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = previous
    return module


def call_import(bridge, params):
    """Вызов РЕАЛЬНОЙ cmd_import_take; перехват NDJSON stdout и кода выхода.

    Возвращает {'exit', 'result', 'error'}: при успехе exit=None и result=dict;
    при отказе мост печатает {"type":"error",...} и выходит с кодом 1.
    """
    buffer = io.StringIO()
    exit_code = None
    result = None
    with contextlib.redirect_stdout(buffer):
        try:
            result = bridge.cmd_import_take(params)
        except SystemExit as exit:
            exit_code = exit.code
    events = []
    for line in buffer.getvalue().splitlines():
        line = line.strip()
        if line:
            events.append(json.loads(line))
    error = events[-1] if events and events[-1].get('type') == 'error' else None
    return {'exit': exit_code, 'result': result, 'error': error}


def expect_failure(response, expected_code, label):
    check(response['exit'] == 1, f'{label}: exit 1')
    check(response['error'] is not None, f'{label}: error-событие на stdout')
    check(response['error'] and response['error'].get('code') == expected_code,
          f'{label}: код {expected_code}')
    check(bool(response['error'] and response['error'].get('message')), f'{label}: сообщение есть')


def stage_file(data_dir, payload, name=None):
    staging = data_dir / 'input' / 'staging'
    staging.mkdir(parents=True, exist_ok=True)
    path = staging / f'{name or uuid.uuid4().hex}.mp4'
    path.write_bytes(payload)
    return path


def take_params(board_id, shot_id, source_file, sha, width=640, height=352,
                duration=3.5, asset_version_id='a1b2c3d4' + '0' * 24,
                project_id='c3d4e5f6' + '0' * 24, has_audio=True):
    return {'boardId': board_id, 'shotId': shot_id, 'sourceFile': str(source_file),
            'sha256': sha, 'width': width, 'height': height, 'durationS': duration,
            'assetVersionId': asset_version_id, 'projectId': project_id,
            'hasAudio': has_audio}


def clip_count(board_dir):
    runs = board_dir / 'runs'
    return len(list(runs.glob('*/clip.mp4'))) if runs.is_dir() else 0


def main():
    if not BRIDGE_PATH.is_file():
        print('Bridge script is missing.', file=sys.stderr)
        return 2
    bridge = import_bridge()
    check(callable(getattr(bridge, 'cmd_import_take', None)),
          'cmd_import_take импортирована из scripts/storyboard_bridge.py (importlib)')
    check(bridge._mods is None, 'мост импортирован без setup(): _mods пуст до инъекции')

    with tempfile.TemporaryDirectory(prefix='sb-import-take-smoke-') as temporary:
        root = Path(temporary) / 'root'
        data_dir = Path(temporary) / 'data'
        staging = data_dir / 'input' / 'staging'
        staging.mkdir(parents=True)
        store = FakeStoryboardStore(data_dir / 'projects')
        # Имитация ТОЛЬКО внешней границы: мост трогает реальные файлы и JSON.
        bridge._mods = {
            'root': root, 'data': data_dir, 'store': store,
            'staging': staging, 'store_mod': FakeStoreMod(),
        }
        board1 = uuid.uuid4().hex
        board2 = uuid.uuid4().hex
        board3 = uuid.uuid4().hex
        board4 = uuid.uuid4().hex
        board5 = uuid.uuid4().hex
        store.create(board1, ('SH001', 'SH002'))
        store.create(board2, ('SH001',))
        store.create(board3, ('SH001',))
        store.create(board4, ('SH001',))
        store.create(board5, ('SH001',))

        print('[1] отказы формата: boardId/shotId/source/sha/размеры/длительность')
        outside_file = Path(temporary) / 'outside.mp4'
        outside_file.write_bytes(PAYLOAD_A)
        secret_file = data_dir / 'secret.mp4'
        secret_file.write_bytes(PAYLOAD_A)
        # Валидный staged-источник для отказов, которые проверяются ПОСЛЕ
        # проверки вхождения (sha/размеры/длительность): иначе сработала бы
        # не та ветка валидации.
        valid_source = stage_file(data_dir, PAYLOAD_A)
        cases = [
            ('boardId не 32-hex', take_params('ZZZ', 'SH001', valid_source, SHA_A)),
            ('boardId traversal', take_params('../' + '0' * 30, 'SH001', valid_source, SHA_A)),
            ('boardId отсутствует', take_params(None, 'SH001', valid_source, SHA_A)),
            ('shotId не SHnnn', take_params(board1, 'SH1', valid_source, SHA_A)),
            ('shotId отсутствует', take_params(board1, None, valid_source, SHA_A)),
            ('sourceFile вне input', take_params(board1, 'SH001', outside_file, SHA_A)),
            ('sourceFile ..-трюк', take_params(board1, 'SH001', str(data_dir / 'input' / '..' / 'secret.mp4'), SHA_A)),
            ('sourceFile отсутствует', take_params(board1, 'SH001', staging / 'нет-такого.mp4', SHA_A)),
            ('sha короткий', take_params(board1, 'SH001', valid_source, SHA_A[:63])),
            ('sha заглавные', take_params(board1, 'SH001', valid_source, SHA_A.upper())),
            ('sha не hex', take_params(board1, 'SH001', valid_source, 'g' * 64)),
            ('sha не строка', take_params(board1, 'SH001', valid_source, 12345)),
            ('ширина меньше предела', take_params(board1, 'SH001', valid_source, SHA_A, width=16)),
            ('ширина больше предела', take_params(board1, 'SH001', valid_source, SHA_A, width=8193)),
            ('ширина не int', take_params(board1, 'SH001', valid_source, SHA_A, width='640')),
            ('высота ноль', take_params(board1, 'SH001', valid_source, SHA_A, height=0)),
            ('длительность ноль', take_params(board1, 'SH001', valid_source, SHA_A, duration=0)),
            ('длительность отрицательная', take_params(board1, 'SH001', valid_source, SHA_A, duration=-2.0)),
            ('длительность больше часа', take_params(board1, 'SH001', valid_source, SHA_A, duration=3601)),
            ('длительность не число', take_params(board1, 'SH001', valid_source, SHA_A, duration='3.5')),
        ]
        for label, params in cases:
            response = call_import(bridge, params)
            expect_failure(response, 'SB_INVALID', label)
        # ни один отказ не тронул доску и не перенёс файлы
        check(clip_count(store.folder(board1)) == 0, 'после отказов нет clip-файлов')
        check(store.get(board1)['shots'][0]['runs'] == [], 'после отказов нет тейков')
        check(store.get(board1)['shots'][0]['selected_take_id'] is None, 'после отказов нет selected_take_id')
        check(outside_file.is_file() and secret_file.is_file() and valid_source.is_file(),
              'файлы не перенесены (отказы сработали до переноса)')

        print('[2] симлинк за пределом input и отсутствующий board/shot')
        link = staging / f'{uuid.uuid4().hex}.mp4'
        try:
            link.symlink_to(outside_file)
            response = call_import(bridge, take_params(board1, 'SH001', link, SHA_A))
            expect_failure(response, 'SB_INVALID', 'симлинк на файл вне input')
            check(outside_file.is_file(), 'цель симлинка не тронута')
        except OSError:
            skip('симлинк недоступен на этой ФС')
        missing_board = call_import(bridge, take_params('e' * 32, 'SH001', valid_source, SHA_A))
        expect_failure(missing_board, 'SB_NOT_FOUND', 'несуществующая доска')
        missing_shot = call_import(bridge, take_params(board1, 'SH999', valid_source, SHA_A))
        expect_failure(missing_shot, 'SB_NOT_FOUND', 'несуществующий шот')
        check(valid_source.is_file(), 'отказ board/shot не тронул staged-файл')

        print('[3] счастливый импорт: файл в каталоге доски, sha/provenance, selected_take_id')
        basis_before = store.render_basis(board1, 'SH001')
        check(len(basis_before) == 64, 'basis — 64-hex до импорта')
        source = stage_file(data_dir, PAYLOAD_A)
        response = call_import(bridge, take_params(board1, 'SH001', source, SHA_A,
                                                  asset_version_id='a1b2c3d4' + '0' * 24,
                                                  project_id='c3d4e5f6' + '0' * 24,
                                                  duration=3.5, has_audio=True))
        check(response['exit'] is None and isinstance(response['result'], dict), 'импорт успешен (без отказа)')
        run_id = response['result']['runId']
        check(response['result']['shotId'] == 'SH001', 'результат: shotId')
        check(response['result']['replayed'] is False, 'результат: replayed=False')
        check(response['result']['basis'] == basis_before, 'результат: basis совпал с render_basis')
        check(response['result']['width'] == 640 and response['result']['height'] == 352, 'результат: размеры')
        clip = store.folder(board1) / 'runs' / run_id / 'clip.mp4'
        check(clip.is_file(), 'файл создан в каталоге доски runs/<runId>/clip.mp4')
        check(hashlib.sha256(clip.read_bytes()).hexdigest() == SHA_A, 'байты клипа — честные синтетические байты')
        check(not source.exists(), 'staging-файл перенесён (не скопирован)')
        shot = store.find_shot(store.get(board1), 'SH001')
        check(len(shot['runs']) == 1 and shot['runs'][0]['id'] == run_id, 'ровно один тейк записан')
        run = shot['runs'][0]
        check(run['status'] == 'completed', 'тейк завершён')
        check(run['origin'] == 'import', 'origin=import')
        check(run['sha256'] == SHA_A, 'записан переданный sha256')
        check(run['basis'] == basis_before, 'в тейке записан basis')
        check(run['width'] == 640 and run['height'] == 352, 'в тейке размеры')
        check(run['output'] == str(clip), 'путь вывода внутри каталога доски')
        check(run['created_at'] > 0 and run['completed_at'] > 0, 'метки времени проставлены')
        provenance = run['provenance']
        check(provenance['source'] == 'director-asset-import', 'provenance.source')
        check(provenance['assetVersionId'] == 'a1b2c3d4' + '0' * 24, 'provenance.assetVersionId')
        check(provenance['projectId'] == 'c3d4e5f6' + '0' * 24, 'provenance.projectId')
        check(provenance['durationS'] == 3.5, 'provenance.durationS')
        check(provenance['hasAudio'] is True, 'provenance.hasAudio')
        check(isinstance(provenance['importedAt'], float) and provenance['importedAt'] > 0, 'provenance.importedAt')
        check(shot['selected_take_id'] == run_id, 'тейк стал selected_take_id')
        check(clip_count(store.folder(board1)) == 1, 'ровно один clip-файл')

        print('[4] replay: тот же sha+basis+selected — переиспользование без дублей')
        source_again = stage_file(data_dir, PAYLOAD_A)
        response = call_import(bridge, take_params(board1, 'SH001', source_again, SHA_A))
        check(response['result'] and response['result']['replayed'] is True, 'replay: replayed=True')
        check(response['result']['runId'] == run_id, 'replay: тот же runId')
        shot = store.find_shot(store.get(board1), 'SH001')
        check(len(shot['runs']) == 1, 'replay: тейк не продублирован')
        check(shot['selected_take_id'] == run_id, 'replay: selected_take_id не изменился')
        check(clip_count(store.folder(board1)) == 1, 'replay: без второго clip-файла')
        check(source_again.is_file(), 'replay: staging-файл не тронут (импорт не выполнялся)')

        print('[5] новый basis — новый тейк')
        def extend_duration(project):
            store.find_shot(project, 'SH001')['duration_s'] = 9.5
        store.mutate(board1, extend_duration)
        basis_after = store.render_basis(board1, 'SH001')
        check(basis_after != basis_before, 'правка шота изменила basis')
        source_third = stage_file(data_dir, PAYLOAD_A)
        response = call_import(bridge, take_params(board1, 'SH001', source_third, SHA_A))
        check(response['result'] and response['result']['replayed'] is False, 'новый basis: replayed=False')
        run_id_two = response['result']['runId']
        check(run_id_two != run_id, 'новый basis: другой runId')
        shot = store.find_shot(store.get(board1), 'SH001')
        check(len(shot['runs']) == 2, 'новый basis: второй тейк создан')
        check(shot['selected_take_id'] == run_id_two, 'новый basis: selected_take_id переключён')
        check(shot['runs'][0]['basis'] == basis_before and shot['runs'][0]['sha256'] == SHA_A,
              'новый basis: старый тейк не испорчен')
        check(shot['runs'][1]['basis'] == basis_after, 'новый basis: у нового тейка текущий basis')
        check(clip_count(store.folder(board1)) == 2, 'новый basis: два clip-файла')

        print('[6] другой выбранный тейк — дедупликация не срабатывает')
        first = call_import(bridge, take_params(board2, 'SH001', stage_file(data_dir, PAYLOAD_A), SHA_A))
        run_a = first['result']['runId']
        second = call_import(bridge, take_params(board2, 'SH001', stage_file(data_dir, PAYLOAD_B), SHA_B))
        run_b = second['result']['runId']
        check(second['result']['replayed'] is False and run_b != run_a, 'другой файл: новый тейк')
        shot = store.find_shot(store.get(board2), 'SH001')
        check(shot['selected_take_id'] == run_b, 'другой файл: selected — второй тейк')
        # повтор файла A: тейк с тем же sha+basis существует, но НЕ выбран —
        # дедупликация обязана пропустить и создать новый текущий тейк.
        third = call_import(bridge, take_params(board2, 'SH001', stage_file(data_dir, PAYLOAD_A), SHA_A))
        check(third['result'] and third['result']['replayed'] is False, 'невыбранный дубль: replayed=False')
        run_c = third['result']['runId']
        shot = store.find_shot(store.get(board2), 'SH001')
        check(len(shot['runs']) == 3 and shot['selected_take_id'] == run_c, 'невыбранный дубль: создан третий тейк')
        check(shot['runs'][0]['id'] == run_a and shot['runs'][0]['sha256'] == SHA_A,
              'невыбранный дубль: исходный тейк A сохранён')
        check(clip_count(store.folder(board2)) == 3, 'невыбранный дубль: три clip-файла')

        print('[7] неверный sha байтов — отказ и очистка без валидного тейка')
        source = stage_file(data_dir, PAYLOAD_A)
        response = call_import(bridge, take_params(board3, 'SH001', source, 'f' * 64))
        expect_failure(response, 'SB_REJECTED', 'sha не совпал с байтами')
        check('changed during staging' in response['error']['message'], 'сообщение о порче байтов при импорте')
        shot = store.find_shot(store.get(board3), 'SH001')
        check(shot['runs'] == [] and shot['selected_take_id'] is None, 'нет ни тейка, ни выбора')
        check(clip_count(store.folder(board3)) == 0, 'перенесённый файл удалён (cleanup), клипа нет')
        check(not source.exists(), 'staging-файл уже перенесён и не восстановлен (честный текущий предел)')

        print('[8] сбой render_basis — SB_REJECTED, пути вырезаны (scrub)')
        store.fail_basis.add((board4, 'SH001'))
        source = stage_file(data_dir, PAYLOAD_A)
        response = call_import(bridge, take_params(board4, 'SH001', source, SHA_A))
        expect_failure(response, 'SB_REJECTED', 'сбой basis')
        check('<redacted>' in response['error']['message'], 'путь каталога данных вырезан из сообщения')
        check(str(data_dir) not in response['error']['message'] and str(root) not in response['error']['message'],
              'абсолютных путей в сообщении нет')
        check(source.is_file(), 'при отказе basis staging-файл не тронут')
        check(clip_count(store.folder(board4)) == 0, 'при отказе basis тейков нет')
        store.fail_basis.clear()

        print('[9] исключение в store.mutate — код его не перехватывает (проброс наружу)')
        boom = RuntimeError('mutate boom (fake)')
        store.fail_mutate[board5] = boom
        source = stage_file(data_dir, PAYLOAD_A)
        propagated = False
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                bridge.cmd_import_take(take_params(board5, 'SH001', source, SHA_A))
        except RuntimeError as caught:
            propagated = caught is boom
        check(propagated, 'исключение из store.mutate пробрасывается из cmd_import_take '
                           '(мост не перехватывает его; main() перевёл бы в SB_INTERNAL)')
        shot = store.find_shot(store.get(board5), 'SH001')
        check(shot['runs'] == [] and shot['selected_take_id'] is None,
              'после сбоя mutate тейк не зарегистрирован')
        # Честная граница: очистка перенесённого файла на этом пути НЕ поддержана
        # кодом (файл уже в runs/), поэтому проверяем только отсутствие записи.

    print(f'OK: storyboard import-take smoke — {CHECKS} проверок')
    print('ПРИМЕЧАНИЕ: фейковое хранилище НЕ подтверждает настоящий upstream '
          'StoryboardStore; проверена логика моста.', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
