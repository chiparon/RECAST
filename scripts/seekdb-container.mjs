import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const composeFile = fileURLToPath(new URL('../services/code-intelligence-service/infra/docker-compose.yml', import.meta.url));

export function startSeekDbContainer(name = process.env.SEEKDB_CONTAINER || 'forexplore-seekdb', run = spawnSync) {
  const inspect = run('docker', ['container', 'inspect', '--format', '{{.State.Status}}', name], { encoding: 'utf8' });
  if (inspect.status === 0) {
    if (inspect.stdout.trim() === 'running') return;
    if (run('docker', ['start', name], { stdio: 'inherit' }).status !== 0) throw new Error(`Cannot start SeekDB container ${name}.`);
    return;
  }
  if (!/no such (object|container)/i.test(inspect.stderr ?? '')) {
    throw new Error(inspect.error?.message || inspect.stderr?.trim() || 'Docker container inspection failed.');
  }
  const plugin = run('docker', ['compose', 'version'], { stdio: 'ignore' }).status === 0;
  if (!plugin && run('docker-compose', ['version'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('Install Docker Compose or provide a reachable SeekDB endpoint.');
  }
  const args = [...(plugin ? ['compose'] : []), '-f', composeFile, 'up', '-d', 'seekdb'];
  if (run(plugin ? 'docker' : 'docker-compose', args, { stdio: 'inherit', env: { ...process.env, SEEKDB_CONTAINER: name } }).status !== 0) {
    throw new Error(`Compose could not create SeekDB container ${name}.`);
  }
}
