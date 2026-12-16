<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
const props = defineProps<{ videoAssetId: string; imageAssetId: string; fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }>();
// Наложение первого кадра ролика на стартовую картинку для выравнивания:
// используется существующий media URL /v1/assets/:id; видео только muted +
// playsinline + preload, без автоплея; тип проверяется до отображения.
const videoUrl = ref(''); const imageUrl = ref(''); const error = ref(''); const opacity = ref(55); const videoEl = ref<HTMLVideoElement | null>(null);
let objectUrls: string[] = [];
async function load() {
  error.value = '';
  for (const url of objectUrls) URL.revokeObjectURL(url);
  objectUrls = []; videoUrl.value = ''; imageUrl.value = '';
  if (!props.videoAssetId || !props.imageAssetId) return;
  try {
    const [videoResponse, imageResponse] = await Promise.all([
      props.fetchImpl(`/v1/assets/${encodeURIComponent(props.videoAssetId)}`),
      props.fetchImpl(`/v1/assets/${encodeURIComponent(props.imageAssetId)}`),
    ]);
    if (!videoResponse.ok) throw new Error(`VIDEO_ASSET_${videoResponse.status}`);
    if (!imageResponse.ok) throw new Error(`IMAGE_ASSET_${imageResponse.status}`);
    const videoBlob = await videoResponse.blob(); const imageBlob = await imageResponse.blob();
    if (!videoBlob.type.startsWith('video/')) { error.value = 'Проверка типов: видео блокинга должно быть видеофайлом (video/*).'; return; }
    if (!imageBlob.type.startsWith('image/')) { error.value = 'Проверка типов: первый кадр должен быть изображением (image/*).'; return; }
    const videoObjectUrl = URL.createObjectURL(videoBlob); const imageObjectUrl = URL.createObjectURL(imageBlob);
    objectUrls = [videoObjectUrl, imageObjectUrl]; videoUrl.value = videoObjectUrl; imageUrl.value = imageObjectUrl;
  } catch (cause) { error.value = String((cause as Error).message ?? cause); }
}
function seekFirstFrame() {
  const video = videoEl.value; if (!video) return;
  video.pause();
  try { video.currentTime = 0; } catch { /* метаданные ещё не загружены */ }
}
watch(() => [props.videoAssetId, props.imageAssetId], load, { immediate: true });
onBeforeUnmount(() => { for (const url of objectUrls) URL.revokeObjectURL(url); });
</script>
<template>
  <div class="solar-overlay uk-margin-small-top">
    <p class="uk-text-small uk-text-muted">Наложение первого кадра ролика на стартовую картинку: выровните позу, ракурс и свет ползунком прозрачности. Видео не воспроизводится автоматически — нажмите «К первому кадру» или Play.</p>
    <p v-if="error" role="alert" class="uk-text-danger uk-text-small">{{ error }}</p>
    <div v-else-if="videoUrl && imageUrl" class="overlay-stage">
      <img :src="imageUrl" alt="Стартовый кадр (first frame)" class="overlay-layer">
      <video ref="videoEl" :src="videoUrl" muted playsinline preload="metadata" class="overlay-layer" :style="{ opacity: opacity / 100 }"></video>
    </div>
    <div v-if="videoUrl" class="uk-flex uk-flex-middle" style="gap:8px;flex-wrap:wrap">
      <label class="uk-text-small" style="flex:1;min-width:180px">Прозрачность верхнего слоя: {{ opacity }}%
        <input v-model.number="opacity" type="range" min="0" max="100" step="1" class="uk-range">
      </label>
      <button type="button" class="uk-button uk-button-default uk-button-small" @click="seekFirstFrame">К первому кадру</button>
    </div>
    <p class="uk-text-small uk-text-muted">Подсказка: поза, ракурс и направление света в первом кадре должны совпадать со стартовой картинкой. Движущийся свет из блокинга может переноситься в рендер — опишите его в поле «Освещение» брифа.</p>
  </div>
</template>
<style scoped>
.overlay-stage{position:relative;width:100%;max-width:360px;aspect-ratio:640/1152;margin:8px 0;border:1px solid var(--line,#303742);border-radius:8px;overflow:hidden;background:#000}
.overlay-layer{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
</style>