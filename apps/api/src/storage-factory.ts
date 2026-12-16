import { Pool } from 'pg';
import { InMemoryAttemptRepository } from './repository.js';
import { PgAttemptRepository } from './pg-repository.js';
import { PgNodeRepository } from './pg-nodes.js';
import { FilesystemAssetStorage } from '@qwendirector/storage';

export function createAttemptRepository() {
  if ((process.env.QWEN_STORAGE ?? 'memory') === 'postgres') {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when QWEN_STORAGE=postgres');
    const url = process.env.DATABASE_URL;
    const pool = url === 'postgresql:///qwendirector'
      ? new Pool({ host: '/var/run/postgresql', user: process.env.PGUSER ?? 'postgres', database: 'qwendirector', max: 5 })
      : new Pool({ connectionString: url, max: 5 });
    // Dedicated operator pool for the admin gate surface, created ONLY when a
    // non-empty QWEN_GATE_OPERATOR_DATABASE_URL is configured. No fallback to
    // the runtime URL: without it the repository fails closed per request.
    // The URL itself is never logged or returned.
    const operatorUrl = process.env.QWEN_GATE_OPERATOR_DATABASE_URL;
    const operatorPool = typeof operatorUrl === 'string' && operatorUrl.trim()
      ? new Pool({ connectionString: operatorUrl, max: 2 })
      : undefined;
    return new PgAttemptRepository(pool, operatorPool);
  }
  return new InMemoryAttemptRepository();
}

export function createNodeRepository() {
  if ((process.env.QWEN_STORAGE ?? 'memory') !== 'postgres') return null;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required when QWEN_STORAGE=postgres');
  const url = process.env.DATABASE_URL;
  const pool = url === 'postgresql:///qwendirector'
    ? new Pool({ host: '/var/run/postgresql', user: process.env.PGUSER ?? 'postgres', database: 'qwendirector', max: 5 })
    : new Pool({ connectionString: url, max: 5 });
  return new PgNodeRepository(pool);
}

export function createAssetStorage() {
  return new FilesystemAssetStorage(process.env.QWEN_ASSET_ROOT ?? '.data/assets');
}
