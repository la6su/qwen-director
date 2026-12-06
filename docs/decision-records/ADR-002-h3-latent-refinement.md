# ADR-002: H3 latent refinement остаётся частью одного QwenDirector job

- Дата: 2026-11-17.
- Статус: принято для локального production test.
- Область: H3 workflow profiles, graph validation и generation provenance.

## Контекст

В локальной ComfyUI есть H3 3D latent upscale и `MMH3UltimateUpscale`, который может увеличить и повторно семплировать H3 video latent, сохраняя audio latent. Старый reference workflow содержит узел `SelfLiftH3Sampler`, которого нет в текущем `/object_info`; его T2V ветка не подаёт актуальный RefMod. Для тестирования высокодетального результата нужен граф, который сохраняет Ref2VA, still reference и RefMod без изменения структуры базового H3 sampler.

QwenDirector ранее направлял любой граф с `MMH3UltimateUpscale` в специальный VEDA boundary, требующий другую структуру с двумя `VHS_VideoCombine` outputs и `VedaSparseAttention`. Это блокировало обычный Ref2VA graph с одной финальной `SaveVideo`, где upscale добавлен после базового H3 sampler.

## Решение

Оставить generation/refinement в одном неизменяемом QwenDirector job: ручное утверждение, один worker attempt, fencing, собранные outputs и CAS provenance. Обычная H3 boundary остаётся активной для downstream `MMH3UltimateUpscale` graph; VEDA-specific validation выбирается по `VedaSparseAttention` marker. Read-only runtime preflight проверяет все ComfyUI class/socket schemas и наличие выбранного 3D upscaler model file. Job QC сравнивает исходный результат с тем же H3 shot после H3 3D latent refinement.

Оригинальный reference workflow сохраняется как локальный reference и не перезаписывается. DLSS5 остаётся отдельным post-process вопросом и не смешивается с оценкой H3 native latent refinement.

## Последствия и ограничения

- Prompt, input still, RefMod, low-resolution sampler и audio track сохраняются в обычном immutable snapshot.
- Refinement не является отдельным скрытым ComfyUI запуском: его точные узлы и модель входят в workflow revision/hash.
- Boundary проверяет структурную связь базового sampler с финальным output; визуальную идентичность, микротекстуры, temporal shimmer, crop и звук по-прежнему проверяет человек. Требуется локальная визуальная проверка.
- Этот адаптер не гарантирует, что конкретная H3 LoRA, denoise schedule или GPU memory дадут хороший результат. Не снижать разрешение автоматически при OOM.
