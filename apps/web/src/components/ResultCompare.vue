<script setup lang="ts">
import { computed } from 'vue';
import ImageExecutionSummary from './ImageExecutionSummary.vue';
import { diffSnapshots } from '../image-execution-diff';
import type { ImageExecution } from '@qwendirector/workflow-adapters/image-execution';

export interface CompareSide { label: string; snapshot?: ImageExecution | null; imageUrl?: string }
const props = defineProps<{ left: CompareSide; right: CompareSide }>();
const emit = defineEmits<{ reuse: [side: 'left' | 'right'] }>();
const diff = computed(() => diffSnapshots(props.left.snapshot, props.right.snapshot));
const sides = computed(() => ([
  { key: 'left' as const, ...props.left },
  { key: 'right' as const, ...props.right },
]));
const anyDiff = computed(() => diff.value.seed || diff.value.canvas || diff.value.promptSource || diff.value.samplerId);
</script>

<template>
  <section class="uk-margin-top" aria-label="Сравнение двух результатов">
    <strong>Сравнение результатов</strong>
    <div class="uk-grid-small uk-child-width-1-2@s uk-margin-small-top" uk-grid>
      <div v-for="side in sides" :key="side.key">
        <div class="uk-card uk-card-default uk-card-small uk-card-body">
          <h4 class="uk-margin-small-bottom">{{ side.label }}</h4>
          <img v-if="side.imageUrl" :src="side.imageUrl" :alt="side.label" style="max-width:100%;height:auto" />
          <ImageExecutionSummary :snapshot="side.snapshot" />
          <button class="uk-button uk-button-small uk-button-secondary uk-margin-small-top" type="button" @click="emit('reuse', side.key)">Переиспользовать параметры</button>
        </div>
      </div>
    </div>
    <p class="uk-text-small uk-margin-small-top" aria-label="Различия параметров">
      <span class="uk-text-muted">Различия: </span>
      <span v-if="diff.seed" class="uk-label uk-label-warning uk-margin-small-right">seed</span>
      <span v-if="diff.canvas" class="uk-label uk-label-warning uk-margin-small-right">холст</span>
      <span v-if="diff.promptSource" class="uk-label uk-label-warning uk-margin-small-right">промпт</span>
      <span v-if="diff.samplerId" class="uk-label uk-label-warning uk-margin-small-right">sampler</span>
      <span v-if="!anyDiff" class="uk-text-muted">нет</span>
    </p>
  </section>
</template>
