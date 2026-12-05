import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';

const root = await mkdtemp(join(tmpdir(), 'qwendirector-asset-read-'));
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_ASSET_ROOT = root;
const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const parent = randomUUID(), child = randomUUID();
const bytes = Buffer.alloc(96 * 1024, 0xa5);
bytes.write(child);
const digest = createHash('sha256').update(bytes).digest('hex');
const key = `cas/${digest.slice(0, 2)}/${digest}`;
const blob = join(root, key);
try {
  await pool.query(`insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance,asset_kind,tags) values
    ($1,$3,1,'image/png',$4,'{}','actor','["hero"]'),($2,$5,$6,'image/png',$7,$8,'layout','["wide"]')`,
    [parent, child, createHash('sha256').update(parent).digest('hex'), `smoke/${parent}`, digest, bytes.length, key, JSON.stringify({ derivedFromAssetVersionIds:[parent] })]);
  const base = await app.listen({ host:'127.0.0.1', port:0 });
  const get = path => fetch(base + path, { signal: AbortSignal.timeout(5000) });
  const url = `/v1/assets/${child}`;
  const lineage = await get(`${url}/lineage`);
  assert.equal(lineage.status, 200);
  const body = await lineage.json();
  assert.equal(body.assetKind, 'layout');
  assert.equal(body.parents[0].id, parent);

  await mkdir(dirname(blob), { recursive:true });
  await writeFile(blob, bytes);
  const asset = await get(url);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'image/png');
  assert.equal(asset.headers.get('content-length'), String(bytes.length));
  assert.equal(asset.headers.get('content-disposition'), `inline; filename="${digest}"`);
  assert.equal(asset.headers.get('x-content-sha256'), digest);
  assert.equal(asset.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), bytes);

  async function checkError(path, status, code) {
    const response = await get(path);
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
    assert.deepEqual(await response.json(), { code });
    assert.equal(response.headers.get('content-disposition'), null);
    assert.equal(response.headers.get('x-content-sha256'), null);
    if (status === 404) assert.doesNotMatch(response.headers.get('cache-control') ?? '', /immutable/);
    else assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  await checkError(`/v1/assets/${randomUUID()}`, 404, 'NOT_FOUND');
  await unlink(blob);
  await checkError(url, 410, 'ASSET_BLOB_MISSING');
  await writeFile(blob, bytes);
  const restored = await get(url);
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), bytes);
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    await chmod(blob, 0o000);
    await checkError(url, 500, 'ASSET_BLOB_READ_FAILED');
  }
  await unlink(blob);
  await mkdir(blob);
  await checkError(url, 500, 'ASSET_BLOB_READ_FAILED');
  console.log('OK: AssetVersion lineage and HTTP downloads distinguish missing metadata, missing blobs and read failures');
} finally {
  await pool.query('delete from asset_versions where id=any($1::uuid[])', [[parent, child]]);
  await pool.end();
  await app.close();
  await rm(root, { recursive:true, force:true });
}
