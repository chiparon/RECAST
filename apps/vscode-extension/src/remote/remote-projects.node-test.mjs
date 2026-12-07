import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { packProject } from './project-archive.mjs';
import { createJobServer } from './job-server.mjs';
import { RemoteProjects } from './client-api.mjs';

test('two clients submit independent projects, reconnect and retrieve generated files and a report', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recast-projects-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const opts = { directory: path.join(root, 'jobs'), users: { alice: 'alice-token', bob: 'bob-token' },
    execute: async ({ directory, requirement, signal, update }) => {
      update('generating', 'writing');
      await wait(80, undefined, { signal });
      const source = path.join(directory, 'source');
      assert.deepEqual(await readdir(source), ['project.py']);
      await writeFile(path.join(source, 'output.py'), requirement);
      await writeFile(path.join(directory, 'report.md'), 'test passed');
      await pipeline(packProject(source), createWriteStream(path.join(directory, 'result.tar.gz')));
    } };
  async function open() {
    const service = await createJobServer(opts);
    await new Promise(done => service.api.listen(0, '127.0.0.1', done));
    return { service, base: 'http://127.0.0.1:' + service.api.address().port };
  }
  let { service, base } = await open();
  t.after(() => service.close());
  const src = path.join(root, 'skeleton'); await mkdir(src);
  await writeFile(path.join(src, 'project.py'), '# skeleton'); await writeFile(path.join(src, '.env'), 'secret');
  const alice = new RemoteProjects(base, 'alice-token'), bob = new RemoteProjects(base, 'bob-token');
  await assert.rejects(new RemoteProjects(base, 'wrong').health());
  await alice.health();
  const [a,b] = await Promise.all([alice.submit(src, '同名工程', 'first'), bob.submit(src, '同名工程', 'second')]);
  assert.notEqual(a.id, b.id); await assert.rejects(bob.get(a.id));
  await assert.rejects(alice.download(b.id, root)); await assert.rejects(alice.cancel(b.id));
  await bob.cancel(b.id);
  async function terminal(client, id) {
    for (let i = 0; i < 200; i++) {
      const status = (await client.get(id)).status;
      if (!['created','queued','running','uploading'].includes(status)) return status;
      await wait(15);
    }
    throw Error('timeout');
  }
  assert.equal(await terminal(alice, a.id), 'completed'); assert.equal(await terminal(bob, b.id), 'cancelled');
  await service.close(); ({ service, base } = await open());
  const again = new RemoteProjects(base, 'alice-token');
  assert.deepEqual((await again.list()).map(j => j.id), [a.id]);
  const dest = await again.download(a.id, root);
  assert.equal(await readFile(path.join(dest,'output.py'),'utf8'), 'first');
  assert.equal(await again.report(a.id), 'test passed');
  assert.equal(await readFile(path.join(src,'project.py'),'utf8'), '# skeleton');
});
