import { constants } from 'node:fs';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createKylinRuntimeConfig, kylinRuntimeConfigPath } from './kylin-runtime-config.mjs';
import { inferEmbeddingVariant } from './embedding-identity.mjs';

async function writeConfig() {
  if (process.platform !== 'linux') throw new Error('Run this command on the Linux deployment host.');
  const environment = { ...process.env };
  if (!path.isAbsolute(environment.ADAPTATION_CODEX_COMMAND ?? '')) {
    throw new Error('Set ADAPTATION_CODEX_COMMAND to the absolute path of the bundled Codex executable.');
  }
  await access(environment.ADAPTATION_CODEX_COMMAND, constants.X_OK);
  const nodeBin = path.dirname(process.execPath);
  const codexBin = path.dirname(environment.ADAPTATION_CODEX_COMMAND);
  const pathEntries = [...new Set([nodeBin, codexBin])];
  // Validate the endpoint before making a request. The live model determines
  // the variant used in SeekDB, even when the machine falls back to CPU.
  const config = createKylinRuntimeConfig({ ...environment, CODE_INTELLIGENCE_EMBEDDING_VARIANT: 'pending' }, pathEntries);
  config.environment.CODE_INTELLIGENCE_EMBEDDING_VARIANT = await inferEmbeddingVariant(environment.CODE_INTELLIGENCE_EMBEDDING_URL);
  const target = kylinRuntimeConfigPath();
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const staging = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(staging, target);
  } finally {
    await rm(staging, { force: true });
  }
  console.log(`RECAST Remote-SSH configuration saved to ${target}`);
}

writeConfig().catch(error => {
  console.error(`Cannot prepare the Kylin Remote-SSH configuration: ${error.message}`);
  process.exitCode = 1;
});
