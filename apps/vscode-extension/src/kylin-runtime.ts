import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { kylinRuntimeConfigPath, validateKylinRuntimeConfig } from '../../../scripts/kylin-runtime-config.mjs';

/** Load the opt-in Linux profile from the extension host user's home. */
export function applyKylinRuntimeEnvironment(environment = process.env, platform = process.platform, home?: string): void {
  if (platform !== 'linux') return;
  const file = kylinRuntimeConfigPath(home);
  let descriptor: number;
  try { descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`Cannot open RECAST Kylin runtime configuration at ${file}.`, { cause: error });
  }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > 64 * 1024 ||
        (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) {
      throw new Error('Expected a regular configuration file owned by the extension host user.');
    }
    const config = validateKylinRuntimeConfig(JSON.parse(readFileSync(descriptor, 'utf8')));
    const entries = [...config.pathEntries, ...(environment.PATH ?? '').split(':').filter(Boolean)];
    Object.assign(environment, config.environment, { PATH: [...new Set(entries)].join(':') });
  } catch (error) {
    throw new Error(`Invalid RECAST Kylin runtime configuration at ${file}. Rerun scripts/write-kylin-runtime-config.mjs.`, { cause: error });
  } finally {
    closeSync(descriptor);
  }
}
