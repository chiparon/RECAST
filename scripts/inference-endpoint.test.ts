import { expect, it } from 'vitest';
import { externalEndpoint, probeInference } from './inference-endpoint.mjs';

it('respects remote and forwarded URLs while retaining the default managed endpoint', () => {
  expect(externalEndpoint('http://127.0.0.1:4021/v1/embeddings', 4021, '/v1/embeddings')).toBeUndefined();
  expect(externalEndpoint('https://models.example/api/embeddings', 4021, '/v1/embeddings')?.pathname).toBe('/api/embeddings');
  expect(externalEndpoint('http://127.0.0.1:5021/v1/embeddings', 4021, '/v1/embeddings')?.port).toBe('5021');
  expect(() => externalEndpoint('file:///models', 4021, '/v1/embeddings')).toThrow();
});

it('checks actual vector dimensions, model identity and reranking response semantics', async () => {
  const check = (kind: string, body: unknown) => probeInference(kind, 'http://example.test', 'fixture', 2,
    async () => Response.json(body));
  await check('embedding', { data: [{embedding: [0, 1]}] });
  await expect(check('embedding', { data: [{embedding: [1]}] })).rejects.toThrow('dimension');
  await expect(check('embedding', { model: 'wrong' })).rejects.toThrow('identity');
  await check('rerank', {results: [{index: 0, relevance_score: 0.8}]});
  await expect(check('rerank', {results: []})).rejects.toThrow('score');
});
