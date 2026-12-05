import assert from 'node:assert/strict';
process.env.QWEN_STORAGE = 'memory';
process.env.QWEN_API_AUTOSTART = 'false';
const { app } = await import('../apps/api/src/index.ts');
const graph = {
  '1': { class_type:'LoadImage', inputs:{ image:'base.png' } },
  '2': { class_type:'TextEncodeQwenImage21', inputs:{ resolution:0, 'images.image_1':['7',0], 'images.image_2':['1',0] } },
  '3': { class_type:'EmptyLatentImage', inputs:{ width:1659, height:948, batch_size:1 } },
  '4': { class_type:'ComfySwitchNode', inputs:{ switch:true, on_true:['3',0], on_false:['9',0] } },
  '5': { class_type:'KSampler', inputs:{ latent_image:['4',0], positive:['2',0], negative:['2',1] } },
  '6': { class_type:'SaveImageAdvanced', inputs:{ images:['10',0] } },
  '7': { class_type:'LoadImage', inputs:{ image:'detail.png' } },
  '8': { class_type:'VAELoader', inputs:{ vae_name:'fixture.safetensors' } },
  '9': { class_type:'VAEEncode', inputs:{ pixels:['7',0], vae:['8',0] } },
  '10': { class_type:'VAEDecode', inputs:{ samples:['5',0], vae:['8',0] } },
};
try {
  const response = await app.inject({ method:'POST', url:'/v1/workbenches/validate', payload:{ kind:'image-edit', graph, imageNodeIds:['7','1'] } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().graph['4'].inputs.switch, false);
  assert.equal(graph['4'].inputs.switch, true, 'request graph remains unchanged');
  assert.equal(response.json().outputBindings['6'], 'image');
  assert.deepEqual(response.json().imageNodeIds, ['7','1'], 'explicit reference input order survives API validation');
  const invalid = await app.inject({ method:'POST', url:'/v1/workbenches/validate', payload:{ kind:'image-edit', graph, imageNodeIds:['1','1'] } });
  assert.equal(invalid.statusCode,400); assert.equal(invalid.json().code,'WORKBENCH_IMAGE_BINDINGS_INVALID');
  console.log('workbench validate API smoke: ok');
} finally { await app.close(); }
