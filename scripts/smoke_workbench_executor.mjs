import { ComfyWorkbenchExecutor } from '@qwendirector/workflow-adapters/executors';
import { readFile } from 'node:fs/promises';
import { startImageBackend } from './lib/qwen-image-worker-fixture.mjs';

const graph = JSON.parse(await readFile(new URL('../workflows/qwen_image_21_layout.api.json', import.meta.url), 'utf8'));
const mock = await startImageBackend({ files: {} });
try {
  for (const [kind, slot] of Object.entries({ actor: 'master', scene: 'establishing', prop: 'master', layout: 'layout' })) {
    const executor = new ComfyWorkbenchExecutor(mock.url, graph, kind, { '9': slot });
    await executor.prepare({ planHash: `smoke-${kind}`, jobId: 'job', attemptId: 'attempt', plan: {} });
  }
} finally {
  await mock.close();
}
console.log('workbench executor smoke: ok');
