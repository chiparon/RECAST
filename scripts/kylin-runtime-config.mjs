import path from 'node:path';
import { homedir } from 'node:os';

const required = [
  'CODE_INTELLIGENCE_SEEKDB_HOST',
  'CODE_INTELLIGENCE_SEEKDB_PORT',
  'CODE_INTELLIGENCE_SEEKDB_DATABASE',
  'CODE_INTELLIGENCE_SEEKDB_VECTOR_DIMENSION',
  'CODE_INTELLIGENCE_EMBEDDING_URL',
  'CODE_INTELLIGENCE_EMBEDDING_MODEL',
  'CODE_INTELLIGENCE_EMBEDDING_VARIANT',
  'CODE_INTELLIGENCE_EMBEDDING_SUPPORTS_DIMENSIONS',
  'CODE_INTELLIGENCE_EMBEDDING_QUERY_PREFIX',
  'CODE_INTELLIGENCE_EMBEDDING_DOCUMENT_PREFIX',
  'CODE_INTELLIGENCE_RERANK_URL',
  'CODE_INTELLIGENCE_RERANK_MODEL',
  'FOREXPLORE_EMBEDDING_PORT',
  'FOREXPLORE_RERANK_PORT',
  'FOREXPLORE_SEMANTIC_QUERY_PORT',
  'RECAST_ADAPTATION_FIXED_PORT',
  'ADAPTATION_PORT',
  'ADAPTATION_CODEX_COMMAND',
];
const optionalPaths = ['PYTHON_COMMAND', 'FOREXPLORE_MODEL_CACHE', 'FOREXPLORE_EMBEDDING_TOOLS'];
const ports = [
  'CODE_INTELLIGENCE_SEEKDB_PORT', 'FOREXPLORE_EMBEDDING_PORT', 'FOREXPLORE_RERANK_PORT',
  'FOREXPLORE_SEMANTIC_QUERY_PORT', 'RECAST_ADAPTATION_FIXED_PORT',
];
const internalValues = new Set([...required, ...optionalPaths]);

export function kylinRuntimeConfigPath(home = homedir()) {
  return path.join(home, '.config', 'recast', 'kylin-runtime.json');
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasLineBreak(value) {
  return value.includes('\0') || value.includes('\r') || value.includes('\n');
}

function isPath(value) {
  return typeof value === 'string' && path.posix.isAbsolute(value) && !value.includes(':') && !hasLineBreak(value);
}

/** Capture the public deployment contract, excluding API keys and credentials. */
export function createKylinRuntimeConfig(environment, pathEntries) {
  const values = Object.fromEntries([...internalValues].filter(name => environment[name] !== undefined)
    .map(name => [name, environment[name]]));
  return validateKylinRuntimeConfig({ version: 1, environment: values, pathEntries });
}

export function validateKylinRuntimeConfig(config) {
  if (!isRecord(config) || config.version !== 1 || !isRecord(config.environment) ||
      !Array.isArray(config.pathEntries) || config.pathEntries.length > 8 || !config.pathEntries.every(isPath)) {
    throw new Error('Invalid RECAST Kylin runtime configuration.');
  }
  const values = config.environment;
  for (const name of required) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing Kylin runtime setting: ${name}.`);
  }
  for (const [name, value] of Object.entries(values)) {
    if (!internalValues.has(name) || typeof value !== 'string' || !value.trim() || hasLineBreak(value)) {
      throw new Error(`Invalid Kylin runtime setting: ${name}.`);
    }
  }
  for (const name of ['ADAPTATION_CODEX_COMMAND', ...optionalPaths]) {
    if (values[name] !== undefined && !isPath(values[name])) throw new Error(`Expected an absolute Linux path for ${name}.`);
  }
  const servicePorts = ports.map(name => {
    const value = values[name];
    if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) throw new Error(`Invalid TCP port: ${name}.`);
    return value;
  });
  if (new Set(servicePorts).size !== servicePorts.length || values.ADAPTATION_PORT !== values.RECAST_ADAPTATION_FIXED_PORT ||
      values.CODE_INTELLIGENCE_SEEKDB_HOST !== '127.0.0.1' ||
      values.CODE_INTELLIGENCE_EMBEDDING_URL !== `http://127.0.0.1:${values.FOREXPLORE_EMBEDDING_PORT}/v1/embeddings` ||
      values.CODE_INTELLIGENCE_RERANK_URL !== `http://127.0.0.1:${values.FOREXPLORE_RERANK_PORT}/v1/rerank`) {
    throw new Error('Kylin services must use distinct, consistent loopback ports.');
  }
  return config;
}
