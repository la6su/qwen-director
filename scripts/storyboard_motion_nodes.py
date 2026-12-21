#!/usr/bin/env python3
"""тонкий ComfyUI custom node для раскадровки (previous_shot).

Регистрирует РОВНО два класса установленно расширения
ComfyUI-H3-Motion-Context:

    MiniMaxH3MotionContext     — удержание хвоста предыдущего клипа;
    MiniMaxH3MotionContextTrim — срезка удержанных кадров из готового клипа.

Границы (обязательные):

- Код upstream НЕ копируется и НЕ изменяется. Модуль nodes.py импортируется
  из установленного каталога расширения через синтетический namespace-пакет
  (importlib): submodule_search_locations указывают на каталог расширения,
  __init__.py расширения НЕ загружается — его регистрация дополнительных
  нод и HTTP-маршрутов (register_chain_routes и др.) не происходит.
- Никаких собственных маршрутов, копий и обёрток: только маппинг классов.
- Путь каталога расширения берётся ИЗ ОКРУЖЕНИЯ ХОСТА: переменная
  QWEN_MOTION_CONTEXT_ROOT (абсолютный путь к каталогу, где лежит nodes.py
  установленного ComfyUI-H3-Motion-Context). Значение не логируется.
- Переменная не задана, каталог не читается или импорт nodes.py падает —
  NODE_CLASS_MAPPINGS остаётся ПУСТЫМ: ComfyUI стартует как обычно, а графы
  previous_shot отклоняются валидатором API (честное ожидание, не сбой).
- Файл кладётся в custom_nodes ComfyUI (подключение и проверку на CPU
  выполняет оператор хоста); проверка чистого импорта без ComfyUI-зависимостей
  также даёт пустой маппинг, а не падение.
"""

import importlib
import importlib.machinery
import importlib.util
import os
import sys

_PKG_NAME = 'qwen_storyboard_motion_context_ext'
_ALLOWED_NODES = ('MiniMaxH3MotionContext', 'MiniMaxH3MotionContextTrim')
_DISPLAY_NAMES = {
    'MiniMaxH3MotionContext': 'H3 Motion Context',
    'MiniMaxH3MotionContextTrim': 'H3 Motion Context Trim',
}


def _load_nodes_module():
    """Только модуль nodes из расширения; __init__.py не выполняется."""
    root = os.environ.get('QWEN_MOTION_CONTEXT_ROOT', '').strip()
    if not root:
        return None
    if not os.path.isfile(os.path.join(root, 'nodes.py')):
        return None
    if _PKG_NAME not in sys.modules:
        spec = importlib.machinery.ModuleSpec(_PKG_NAME, loader=None, is_package=True)
        spec.submodule_search_locations = [root]
        sys.modules[_PKG_NAME] = importlib.util.module_from_spec(spec)
    return importlib.import_module(f'{_PKG_NAME}.nodes')


NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}

try:
    _nodes = _load_nodes_module()
except Exception:
    # Любой сбой настройки/импорта — пустой маппинг; диагностика в stderr
    # не требуется: ComfyUI обязан стартовать даже без расширения.
    _nodes = None

if _nodes is not None:
    try:
        _classes = {name: getattr(_nodes, name) for name in _ALLOWED_NODES}
        if all(_classes.values()):
            NODE_CLASS_MAPPINGS = dict(_classes)
            NODE_DISPLAY_NAME_MAPPINGS = {name: _DISPLAY_NAMES[name] for name in _ALLOWED_NODES}
        else:
            NODE_CLASS_MAPPINGS = {}
            NODE_DISPLAY_NAME_MAPPINGS = {}
    except Exception:
        NODE_CLASS_MAPPINGS = {}
        NODE_DISPLAY_NAME_MAPPINGS = {}

__all__ = ['NODE_CLASS_MAPPINGS', 'NODE_DISPLAY_NAME_MAPPINGS']