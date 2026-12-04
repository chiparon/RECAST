/** A non-default endpoint belongs to its operator, including an SSH-forwarded port. */
export function externalEndpoint(value, port, route) {
  if (!value?.trim()) return;
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Inference endpoints require HTTP or HTTPS.');
  if (url.href !== `http://127.0.0.1:${port}${route}`) return url;
}

export async function probeInference(label, url, model, dimension, request = fetch, environment = process.env) {
  if (!model?.trim()) throw new Error(`Configure the model identifier for the external ${label} endpoint.`);
  const embedding = label === 'embedding';
  const payload = embedding ? { model, input: [`${environment.CODE_INTELLIGENCE_EMBEDDING_QUERY_PREFIX ?? ''}readiness`],
    encoding_format: 'float', ...(environment.CODE_INTELLIGENCE_EMBEDDING_SUPPORTS_DIMENSIONS === 'false' ? {} : { dimensions: dimension }) }
    : { model, query: 'readiness', documents: ['ready'], top_n: 1 };
  const headers = { 'content-type': 'application/json' };
  if (embedding && environment.CODE_INTELLIGENCE_EMBEDDING_API_KEY) {
    headers.authorization = `Bearer ${environment.CODE_INTELLIGENCE_EMBEDDING_API_KEY}`;
  }
  const response = await request(url, { method: 'POST', headers,
    body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`${label} inference returned HTTP ${response.status}`);
  const body = await response.json();
  if (body.model && body.model !== model) throw new Error(`${label} model identity mismatch`);
  if (embedding) {
    const vector = body.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length !== dimension || !vector.every(Number.isFinite))
      throw new Error(`Embedding response must contain a finite vector of dimension ${dimension}`);
  } else if (body.results?.[0]?.index !== 0 || !Number.isFinite(body.results[0].relevance_score)) {
    throw new Error('Reranker returned no score for the supplied document');
  }
}
