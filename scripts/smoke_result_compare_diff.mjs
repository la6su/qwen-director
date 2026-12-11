// T-009 unit test: pure snapshot diff (no GPU, no browser). Run: node --import tsx scripts/smoke_result_compare_diff.mjs
import assert from 'node:assert/strict';
const { diffSnapshots } = await import('../apps/web/src/image-execution-diff.ts');
const base = { version: 1, samplerId: 'KSampler', seed: 42, seedSource: 'override', canvas: { source: 'latent', width: 1024, height: 1024 }, promptSource: 'direct' };
const clone = (o) => JSON.parse(JSON.stringify(o));
let failures = 0;
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) failures++; };

const same = diffSnapshots(base, clone(base));
check('identical -> no diff', !same.seed && !same.canvas && !same.promptSource && !same.samplerId);

const dSeed = diffSnapshots(base, { ...clone(base), seed: 7 });
check('different seed -> seed diff', dSeed.seed && !dSeed.canvas);

const dCanvas = diffSnapshots(base, { ...clone(base), canvas: { source: 'latent', width: 768, height: 512 } });
check('different canvas -> canvas diff', dCanvas.canvas && !dCanvas.seed);

const dPrompt = diffSnapshots(base, { ...clone(base), promptSource: 'enhancer' });
check('different promptSource -> diff', dPrompt.promptSource);

const dSampler = diffSnapshots(base, { ...clone(base), samplerId: 'KSamplerAdvanced' });
check('different samplerId -> diff', dSampler.samplerId);

const dNull = diffSnapshots(null, base);
check('null vs snapshot -> no crash, diffs present', dNull.seed && dNull.canvas);

const dInvalid = diffSnapshots({ version: 2 }, base);
check('invalid version treated as null', dInvalid.seed);

console.log(failures === 0 ? 'ALL PASS' : `FAILURES=${failures}`);
process.exit(failures === 0 ? 0 : 1);
