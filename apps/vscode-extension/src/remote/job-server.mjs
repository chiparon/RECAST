import http from 'node:http';
import path from 'node:path';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { extractProject } from './project-archive.mjs';

const active = new Set(['uploading', 'queued', 'running']);
const digest = value => createHash('sha256').update(value).digest();
const fail = (status, message) => Object.assign(new Error(message), { status });
async function requestJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    if ((bytes += chunk.length) > 1024 * 1024) throw fail(413, '需求超过 1 MiB。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw fail(400, '无效的任务描述。'); }
}

export async function createJobServer({ directory, users, execute, log = () => {} }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const jobs = new Map(), controllers = new Map(), workers = new Set(), writes = new Map();
  function persist(job) {
    const data = JSON.stringify(job);
    const dest = path.join(directory, job.id, 'job.json');
    const next = (writes.get(job.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const temp = dest + '.tmp';
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, dest);
    });
    writes.set(job.id, next);
    return next;
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
    let saved;
    try { saved = JSON.parse(await readFile(path.join(directory, entry.name, 'job.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (saved.id !== entry.name) throw Error('Invalid saved job id.');
    if (active.has(saved.status)) {
      saved.status = 'interrupted'; saved.message = '服务重启，任务已中断。';
      await persist(saved);
    }
    jobs.set(saved.id, saved);
  }
  function summary(job) {
    const { requirement, owner, ...view } = job;
    return view;
  }
  function start(job) {
    const controller = new AbortController();
    controllers.set(job.id, controller);
    job.status = 'running';
    const update = (stage, message) => {
      if (controller.signal.aborted || (job.stage === stage && job.message === message)) return;
      job.stage = stage; job.message = message;
      log(job.name + ' · ' + message);
      void persist(job).catch(error => controller.abort(error));
    };
    const work = (async () => {
      try {
        await persist(job);
        await execute({ directory: path.join(directory, job.id), requirement: job.requirement, name: job.name,
          signal: controller.signal, update });
        controller.signal.throwIfAborted();
        job.status = 'completed'; job.message = '结果已就绪';
      } catch (error) {
        job.status = controller.signal.aborted ? 'cancelled' : 'failed';
        job.message = String(controller.signal.aborted ? '任务已取消' : error.message ?? error);
      } finally {
        controllers.delete(job.id); job.finishedAt = new Date().toISOString();
        await persist(job);
      }
    })();
    workers.add(work); void work.then(() => workers.delete(work), error => { workers.delete(work); log(String(error)); });
  }
  const api = http.createServer(async (req, res) => {
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      const route = new URL(req.url, 'http://localhost').pathname;
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const owner = token && Object.entries(typeof users === 'function' ? await users() : users).find(([, stored]) => timingSafeEqual(digest(stored), digest(token)))?.[0];
      if (!owner) throw fail(401, '服务器连接令牌无效。');
      if (route === '/v1/health' && req.method === 'GET') return json(200, { service: 'recast-projects', version: 1 });
      if (route === '/v1/jobs' && req.method === 'GET') return json(200, [...jobs.values()].filter(j => j.owner === owner).reverse().map(summary));
      if (route === '/v1/jobs' && req.method === 'POST') {
        const input = await requestJson(req);
        if (!input || typeof input.requirement !== 'string' || !input.requirement.trim() || input.requirement.length > 8000 || typeof input.name !== 'string' || !input.name.trim()) throw fail(400, '请填写项目名称和 1 到 8000 字的需求。');
        const job = { id: randomUUID(), owner, name: input.name.slice(0, 240), requirement: input.requirement,
          status: 'created', stage: 'upload', message: '等待上传项目', createdAt: new Date().toISOString() };
        await mkdir(path.join(directory, job.id), { mode: 0o700 });
        await persist(job); jobs.set(job.id, job);
        return json(201, summary(job));
      }
      const match = /^\/v1\/jobs\/([a-f0-9-]{36})(?:\/(source|cancel|result|report))?$/.exec(route);
      const job = match && jobs.get(match[1]);
      if (!job || job.owner !== owner) throw fail(404, '没有这个任务。');
      const dir = path.join(directory, job.id), action = match[2];
      if (!action && req.method === 'GET') return json(200, summary(job));
      if (action === 'source' && req.method === 'PUT') {
        if (job.status !== 'created') throw fail(409, '该任务已提交。');
        job.status = 'uploading';
        let temp;
        try {
          temp = await mkdtemp(path.join(dir, 'upload-'));
          await extractProject(req, temp);
          if (job.status !== 'uploading') throw fail(409, '上传已取消。');
          await rename(temp, path.join(dir, 'source')); temp = undefined;
        } catch (error) {
          if (job.status === 'uploading') job.status = 'created';
          await persist(job);
          throw fail(error.status ?? 400, error.message);
        } finally { if (temp) await rm(temp, { recursive: true, force: true }); }
        start(job);
        return json(202, summary(job));
      }
      if (action === 'cancel' && req.method === 'POST') {
        if (controllers.has(job.id)) controllers.get(job.id).abort();
        else if (['created','uploading'].includes(job.status)) { job.status = 'cancelled'; await persist(job); }
        return json(200, summary(job));
      }
      if (['result','report'].includes(action) && req.method === 'GET') {
        if (job.status !== 'completed') throw fail(409, '任务结果尚未就绪。');
        const archive = action === 'result';
        const stream = createReadStream(path.join(dir, archive ? 'result.tar.gz' : 'report.md'));
        res.setHeader('content-type', archive ? 'application/gzip' : 'text/markdown; charset=utf-8');
        await pipeline(stream, res); return;
      }
      throw fail(404, '接口不存在。');
    } catch (error) { if (!res.headersSent && !res.destroyed) json(error.status ?? 500, { error: error.message }); }
  });
  return { api, async close() {
    for (const controller of controllers.values()) controller.abort();
    await Promise.allSettled(workers);
    await new Promise(resolve => api.close(resolve));
  } };
}
