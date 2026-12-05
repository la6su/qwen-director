<script setup lang="ts">
import type { ImageExecution } from '@qwendirector/workflow-adapters/image-execution';
defineProps<{ snapshot?: ImageExecution | null }>();

const promptLabels = {
  direct: 'Прямой текст', enhancer: 'TextGenerate · текст будет сформирован при запуске',
  unknown: 'Источник текста до запуска неизвестен',
};
</script>

<template>
  <section class="uk-margin-small-top uk-text-small" aria-label="Параметры изображения для утверждения">
    <strong>Параметры изображения</strong>
    <p v-if="!snapshot || snapshot.version !== 1" class="uk-margin-remove">У этой версии плана нет снимка действующих параметров.</p>
    <dl v-else class="uk-description-list uk-margin-small-top">
      <dt>Seed изображения · KSampler {{ snapshot.samplerId }}</dt>
      <dd>{{ snapshot.seed ?? 'Неизвестен до запуска' }} · {{ { override: 'из задания', profile: 'из профиля', linked: 'из связанного входа', unknown: 'значение не определено' }[snapshot.seedSource] }}</dd>
      <dt>Холст семплера</dt>
      <dd v-if="snapshot.canvas.source === 'latent'">{{ snapshot.canvas.width ?? '?' }} × {{ snapshot.canvas.height ?? '?' }} пикс.</dd>
      <dd v-else-if="snapshot.canvas.source === 'input-image'">По входному изображению · узел {{ snapshot.canvas.nodeId }}</dd>
      <dd v-else>Размер до запуска неизвестен</dd>
      <dd v-if="snapshot.canvas.overrideIgnored">Размер из задания к этому графу редактирования не применяется.</dd>
      <dt>Положительный промпт</dt><dd>{{ promptLabels[snapshot.promptSource] }}</dd>
    </dl>
  </section>
</template>
