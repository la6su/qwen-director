#!/usr/bin/env bash
# Проверки с локальными заглушками. Нужны Node.js, npm, ffmpeg и ffprobe.
set -eu
cd "$(dirname "$0")/.."
export QWEN_STORAGE=memory QWEN_API_AUTOSTART=false npm_config_offline=true
unset DATABASE_URL QWEN_TEST_DATABASE_URL QWEN_TEST_ADMIN_DATABASE_URL
unset COMFYUI_URL QWEN_LLAMA_URL QWEN_API_TOKEN QWEN_STORYBOARD_ENABLED

# smoke:catalog и smoke:worker-e2e сами переключаются на PostgreSQL.
checks=(
  typecheck build:web
  smoke:dev-demo smoke:workflow-wizard smoke:asset-workbench
  smoke:animatic smoke:animatic-export
  smoke:api smoke:memory-lifecycle smoke:memory-worker-e2e
  smoke:job-polling smoke:job-polling-race smoke:executors
  smoke:workflow-import smoke:qwen-four-references smoke:workflow-requirements
  smoke:steppe-profiles smoke:solar-blocking
)
failed=()
for task in "${checks[@]}"; do
  code=0
  npm run "$task" || code=$?
  printf '  %s  exit=%s\n' "$task" "$code"
  if (( code != 0 )); then failed+=("$task"); fi
done
if (( ${#failed[@]} )); then
  printf 'Ошибки в проверках %s\n' "${failed[*]}" >&2
  exit 1
fi
printf 'Успешных проверок %s\n' "${#checks[@]}"
