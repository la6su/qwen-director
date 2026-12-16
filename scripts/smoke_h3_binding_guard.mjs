import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
process.env.QWEN_STORAGE='postgres'; process.env.QWEN_API_AUTOSTART='false';
const {app}=await import('../apps/api/src/index.ts'); const pool=new pg.Pool({ connectionString: process.env.DATABASE_URL }); const [p,s,sh]=[randomUUID(),randomUUID(),randomUUID()];
// Фикстура : полный валидный H3-путь (сэмплер, запитанный от H3-узла и
// шума, и путь сохранения через него), но без явных image-привязок — API обязан
// отклонить его H3_WORKFLOW_IMAGE_BINDINGS_REQUIRED. Separately — негатив: тот же
// граф, но сэмплер не получает ни H3-условий, ни шума по пути, т.е.
// generation path разорван → H3_WORKFLOW_GENERATION_PATH_DISCONNECTED.
// Production validation не меняется; тест с БД запускает координатор.
const validGraph={
  h:{class_type:'MiniMaxH3ReferenceToVideo',inputs:{prompt:'test'}},
  n:{class_type:'RandomNoise',inputs:{seed:0}},
  s:{class_type:'SamplerCustomAdvanced',inputs:{noise:['n',0],latent_image:['h',0]}},
  v:{class_type:'VAELoader',inputs:{vae_name:'minimax_h3_video_vae_fp16.safetensors'}},
  d:{class_type:'VAEDecode',inputs:{samples:['s',0],vae:['v',0]}},
  save:{class_type:'SaveVideo',inputs:{video:['d',0]}},
  image:{class_type:'LoadImage',inputs:{image:'placeholder.jpg'}},
};
// Негатив для disconnected: сэмплер есть, но путь к H3-узлу разорван.
const disconnectedGraph={...validGraph,s:{class_type:'SamplerCustomAdvanced',inputs:{noise:['n',0],latent_image:['v',0]}}};
try {
  await pool.query('insert into projects(id,name) values($1,$2)',[p,'binding-guard']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)',[s,p,'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)',[sh,s,'shot']);
  const response=await app.inject({method:'POST',url:'/v1/director/jobs',payload:{project:'binding-guard',scene:'scene',shot:'shot',projectId:p,sceneId:s,shotId:sh,prompt:'test',adapterId:'comfyui',workflow:validGraph,idempotencyKey:'binding-guard'}});
  assert.equal(response.statusCode,400); assert.equal(response.json().code,'H3_WORKFLOW_IMAGE_BINDINGS_REQUIRED');
  console.log('OK: полный валидный H3-путь без bindings отклонён H3_WORKFLOW_IMAGE_BINDINGS_REQUIRED');
  const disconnected=await app.inject({method:'POST',url:'/v1/director/jobs',payload:{project:'binding-guard',scene:'scene',shot:'shot',projectId:p,sceneId:s,shotId:sh,prompt:'test',adapterId:'comfyui',workflow:disconnectedGraph,idempotencyKey:'binding-guard-disconnected'}});
  assert.equal(disconnected.statusCode,400); assert.equal(disconnected.json().code,'H3_WORKFLOW_GENERATION_PATH_DISCONNECTED');
  console.log('OK: разорванный generation path отклонён H3_WORKFLOW_GENERATION_PATH_DISCONNECTED');
} finally {
  await pool.query('delete from jobs where shot_id=$1',[sh]);
  await pool.query('delete from shots where id=$1',[sh]);
  await pool.query('delete from scenes where id=$1',[s]);
  await pool.query('delete from projects where id=$1',[p]);
  await pool.end();
  await app.close();
}
