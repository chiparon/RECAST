// @vitest-environment node
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createKylinRuntimeConfig, kylinRuntimeConfigPath } from '../../../scripts/kylin-runtime-config.mjs';
import { applyKylinRuntimeEnvironment } from './kylin-runtime';

const profile = {
  CODE_INTELLIGENCE_SEEKDB_HOST: '127.0.0.1',
  CODE_INTELLIGENCE_SEEKDB_PORT: '30001',
  CODE_INTELLIGENCE_SEEKDB_DATABASE: 'recast',
  CODE_INTELLIGENCE_SEEKDB_VECTOR_DIMENSION: '384',
  CODE_INTELLIGENCE_EMBEDDING_URL: 'http://127.0.0.1:30002/v1/embeddings',
  CODE_INTELLIGENCE_EMBEDDING_MODEL: 'embed@revision',
  CODE_INTELLIGENCE_EMBEDDING_VARIANT: 'cpu-q8',
  CODE_INTELLIGENCE_EMBEDDING_SUPPORTS_DIMENSIONS: 'false',
  CODE_INTELLIGENCE_EMBEDDING_QUERY_PREFIX: 'query: ',
  CODE_INTELLIGENCE_EMBEDDING_DOCUMENT_PREFIX: 'passage: ',
  CODE_INTELLIGENCE_RERANK_URL: 'http://127.0.0.1:30003/v1/rerank',
  CODE_INTELLIGENCE_RERANK_MODEL: 'rerank@revision',
  FOREXPLORE_EMBEDDING_PORT: '30002',
  FOREXPLORE_RERANK_PORT: '30003',
  FOREXPLORE_SEMANTIC_QUERY_PORT: '30004',
  RECAST_ADAPTATION_FIXED_PORT: '30005',
  ADAPTATION_PORT: '30005',
  ADAPTATION_CODEX_COMMAND: '/srv/recast/runtime/bin/codex',
  PYTHON_COMMAND: '/srv/recast/runtime/bin/python',
  FOREXPLORE_MODEL_CACHE: '/srv/recast/model cache',
};
const bins = ['/srv/recast/runtime/node/bin', '/srv/recast/runtime/bin'];

it('loads the opt-in profile for a packaged Linux host with no inherited setup', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'recast-kylin-config-'));
  try {
    const environment = { PATH: '/usr/bin:/srv/recast/runtime/bin', DEEPSEEK_API_KEY: 'from-secret-storage' };
    applyKylinRuntimeEnvironment(environment, 'linux', home);
    expect(environment).toEqual({ PATH: '/usr/bin:/srv/recast/runtime/bin', DEEPSEEK_API_KEY: 'from-secret-storage' });
    const file = kylinRuntimeConfigPath(home);
    await mkdir(path.dirname(file), { recursive: true });
    const config = createKylinRuntimeConfig({ ...profile, DEEPSEEK_API_KEY: 'never-written' }, bins);
    await writeFile(file, JSON.stringify(config));
    applyKylinRuntimeEnvironment(environment, 'win32', home);
    expect(environment).not.toHaveProperty('RECAST_ADAPTATION_FIXED_PORT');
    applyKylinRuntimeEnvironment(environment, 'linux', home);
    expect(environment).toEqual({ ...profile, PATH: [...bins, '/usr/bin'].join(':'), DEEPSEEK_API_KEY: 'from-secret-storage' });
  } finally { await rm(home, { recursive: true, force: true }); }
});

it('rejects non-loopback endpoints and env keys outside the deployment profile', async () => {
  expect(() => createKylinRuntimeConfig({ ...profile, CODE_INTELLIGENCE_EMBEDDING_URL: 'https://example.com' }, bins))
    .toThrow('loopback');
  const home = await mkdtemp(path.join(tmpdir(), 'recast-kylin-invalid-'));
  try {
    const file = kylinRuntimeConfigPath(home);
    await mkdir(path.dirname(file), { recursive: true });
    const config = createKylinRuntimeConfig(profile, bins);
    config.environment.NODE_OPTIONS = '--inspect';
    await writeFile(file, JSON.stringify(config));
    const environment = { PATH: '/usr/bin' };
    expect(() => applyKylinRuntimeEnvironment(environment, 'linux', home)).toThrow('Invalid RECAST Kylin runtime configuration');
    expect(environment).toEqual({ PATH: '/usr/bin' });
  } finally { await rm(home, { recursive: true, force: true }); }
});
