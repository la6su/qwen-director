# Лаборатория оптимизации MiniMax H3

Источник: предоставленная транскрипция ролика «Master MiniMax H3: 10x Faster, Low VRAM & 2K Resolution | ComfyUI Workflow». Настройки из ролика считаются гипотезами до локального A/B.

## Кандидаты

| Профиль | Изменение | Ожидаемый эффект | Риск |
|---|---|---|---|
| `h3-ref2v-draft-4step` | текущая Ref2V Turbo 4-step | минимальная latency | глянцевая кожа, артефакты движения |
| `h3-ref2v-quality-8step` | совместимая Ref2VA 8-step LoRA | лучше texture/identity при умеренной latency | нужна именно Ref2V LoRA и совместимый UNet |
| `h3-attention-sage` | Sage Attention | быстрее и меньше VRAM | custom node/GPU compatibility |
| `h3-attention-hybrid` | Sage на первых блоках, Soul на последующих + Block Cache | дополнительное ускорение | Soul нестабилен, меняет вычислительный граф |
| `h3-latent-upscale` | low-res base → latent upscale → короткий denoise | высокое разрешение при меньшем времени base pass | high-res latent всё равно занимает VRAM, temporal artifacts |

## Правила эксперимента

Каждый кандидат — отдельный immutable workflow profile/revision. В A/B фиксируются один и тот же prompt, seed, Picture/Audio references, width/height, length и output codec. Сохраняются latency, peak VRAM, identity, motion consistency, texture, flicker и audio sync.

Профиль не становится quality-default по одному удачному запуску. Минимум три повторения на целевой GPU и ручная проверка кадров/видео. Если меняется тип режима (FL2V ↔ Ref2V), это не A/B одной задачи, а отдельная capability-линейка.

## Карточка контрольного прогона

Для каждого запуска сохраняем в manifest:

```text
profile_id / profile_revision / graph_hash
workflow_mode (ref2v | fl2v)
loras + model digests
prompt_hash / seed / reference_asset_version_ids
width / height / length / fps
wall_time_ms / peak_vram_mb / output_sha256
identity / motion / texture / flicker / audio_sync (1–5)
operator / decision (keep | reject | investigate)
```

Сравниваются только строки с одинаковыми входными параметрами и одним `workflow_mode`. Любое изменение LoRA, UNet, attention или cache создаёт новую revision и новую карточку.
