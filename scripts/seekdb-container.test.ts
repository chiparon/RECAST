import { describe, expect, it, vi } from 'vitest';
import { startSeekDbContainer } from './seekdb-container.mjs';

describe('SeekDB startup', () => {
  for (const [state, commands] of [
    ['running', ['docker container']],
    ['exited', ['docker container', 'docker start']],
    ['missing', ['docker container', 'docker compose', 'docker compose']],
    ['standalone', ['docker container', 'docker compose', 'docker-compose version', 'docker-compose -f']],
  ] as const) {
    it(`handles ${state} container or Compose configuration`, () => {
      const run = vi.fn((command: string, args: string[]) => {
        if (args[0] === 'container' && ['missing', 'standalone'].includes(state)) return { status: 1, stderr: 'No such container: test' };
        if (state === 'standalone' && command === 'docker' && args[0] === 'compose') return { status: 1 };
        return { status: 0, stdout: state };
      });
      startSeekDbContainer('test', run);
      expect(run.mock.calls.map(([cmd, args]) => `${cmd} ${args[0]}`)).toEqual(commands);
    });
  }
  it('does not create a container when the engine denies access', () => {
    const run = vi.fn(() => ({ status: 1, stderr: 'permission denied' }));
    expect(() => startSeekDbContainer('test', run)).toThrow('permission denied');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
