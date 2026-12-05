import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveImageExecution, applyImageExecution } from '../packages/workflow-adapters/src/image-execution.ts';
import { prepareWorkbenchGraph } from '../packages/workflow-adapters/src/workbench-catalog.ts';

const load = async name => JSON.parse(await readFile(new URL('../workflows/' + name, import.meta.url), 'utf8'));
const base = await load('qwen_image_2.1_text_to_image.api.json');
const imported = await load('last_record_qwen_image21_storyboard_two_character_shop_v1.api.json');
const edit = prepareWorkbenchGraph('image-edit', imported.graph);
const generate = (input = {}, graph = base) => resolveImageExecution('image-generate', graph, input);

assert.deepEqual(generate(), {
  version: 1, samplerId: '7', seed: 218274, seedSource: 'profile', promptSource: 'direct',
  canvas: {source: 'latent', nodeId: '4', width: 1024, height: 1024},
});
for (const seed of [0, 42, Number.MAX_SAFE_INTEGER]) {
  const snapshot = generate({seed, width: 768, height: 512});
  const wire = structuredClone(base);
  applyImageExecution(wire, snapshot);
  assert.equal(wire['7'].inputs.seed, seed);
  assert.deepEqual([wire['4'].inputs.width, wire['4'].inputs.height], [768, 512]);
}
for (const seed of [2 ** 53, -1, 0.1, null, '42', NaN]) assert.throws(() => generate({seed}), /INVALID_SEED/);
assert.equal(base['7'].inputs.seed, 218274);

const seedLink = structuredClone(base);
seedLink['7'].inputs.seed = ['seed-node', 0];
assert.throws(() => generate({seed: 42}, seedLink), /LINKED_SEED/);
const linked = generate({}, seedLink);
assert.deepEqual([linked.seed, linked.seedSource], [null, 'linked']);
applyImageExecution(seedLink, linked);
assert.deepEqual(seedLink['7'].inputs.seed, ['seed-node', 0]);

const linkedCanvas = structuredClone(base);
linkedCanvas.dimension = {class_type: 'PrimitiveInt', inputs: {value: 640}};
linkedCanvas['4'].inputs.width = ['dimension', 0];
assert.throws(() => generate({width: 768}, linkedCanvas), /LINKED_SIZE/);
const partial = generate({height: 512}, linkedCanvas);
assert.equal(partial.canvas.width, undefined);
applyImageExecution(linkedCanvas, partial);
assert.deepEqual(linkedCanvas['4'].inputs.width, ['dimension', 0]);
assert.equal(linkedCanvas['4'].inputs.height, 512);
assert.throws(() => generate({height: 0}), /INVALID_SIZE/);
const unknownCanvas = structuredClone(base);
unknownCanvas['7'].inputs.latent_image = ['missing', 0];
assert.throws(() => generate({width: 512}, unknownCanvas), /AMBIGUOUS_SAMPLER/);
assert.throws(() => applyImageExecution(base, {...generate(), version: 2}), /UNKNOWN_VERSION/);

const staged = structuredClone(base);
staged.earlier = structuredClone(staged['7']);
staged['7'].inputs.latent_image = ['earlier', 0];
assert.throws(() => generate({seed: 42}, staged), /AMBIGUOUS_SAMPLER/);
staged['7'].inputs.latent_image = ['4', 0];
const withDeadBranch = generate({seed:42}, staged);
applyImageExecution(staged, withDeadBranch);
assert.equal(staged.earlier.inputs.seed, 218274);

const snapshot = resolveImageExecution('image-edit', edit, {seed: 42, width: 768, height: 512});
assert.equal(snapshot.promptSource, 'enhancer');
assert.deepEqual(snapshot.canvas, {source:'input-image', nodeId:'470', overrideIgnored:true});
const wire = structuredClone(edit);
applyImageExecution(wire, snapshot);
assert.equal(wire[snapshot.samplerId].inputs.seed, 42);
assert.deepEqual(wire['459:500'], edit['459:500']);
assert.deepEqual(wire['459:456'], edit['459:456']);
const dynamic = structuredClone(edit);
dynamic['459:484'].inputs.switch = ['dynamic', 0];
assert.equal(resolveImageExecution('image-edit', dynamic, {}).promptSource, 'unknown');
dynamic['459:484'].inputs.switch = true;
dynamic['459:484'].inputs.on_true = ['459:480', 0];
assert.equal(resolveImageExecution('image-edit', dynamic, {}).promptSource, 'unknown');
console.log('OK: frozen image settings, active sampler, linked inputs, enhancer, safe seed bounds and reference canvas');
