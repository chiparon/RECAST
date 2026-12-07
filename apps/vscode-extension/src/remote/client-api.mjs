import path from 'node:path';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { packProject, extractProject } from './project-archive.mjs';

export function serverUrl(value) {
  const url = new URL(value.trim());
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('请输入服务器的 HTTP(S) 地址。');
  return url.href.replace(/\/+$/, '');
}
export class RemoteProjects {
  constructor(base, token) { this.base = serverUrl(base); this.token = token; }
  async request(route, init = {}) {
    const res = await fetch(this.base + route, { ...init, redirect: 'error', headers: { ...init.headers, authorization: 'Bearer ' + this.token } });
    if (!res.ok) throw Error((await res.json().catch(() => undefined))?.error || 'RECAST HTTP ' + res.status);
    return res;
  }
  async health() {
    const info = await (await this.request('/v1/health', { signal: AbortSignal.timeout(10000) })).json();
    if (info.service !== 'recast-projects' || info.version !== 1) throw Error('此地址没有运行 RECAST 项目服务。');
  }
  async submit(source, name, requirement, signal) {
    const job = await (await this.request('/v1/jobs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, requirement }), signal })).json();
    try {
      return await (await this.request('/v1/jobs/' + job.id + '/source', { method: 'PUT', body: packProject(source), duplex: 'half', signal })).json();
    } catch (error) {
      // A lost reply can follow a successful upload. Recover that job on reconnect.
      if (signal?.aborted) await this.cancel(job.id).catch(() => {});
      throw error;
    }
  }
  async list() { return (await this.request('/v1/jobs')).json(); }
  async get(id) { return (await this.request('/v1/jobs/' + encodeURIComponent(id))).json(); }
  async cancel(id) { await this.request('/v1/jobs/' + encodeURIComponent(id) + '/cancel', { method: 'POST' }); }
  async report(id) { return (await this.request('/v1/jobs/' + encodeURIComponent(id) + '/report')).text(); }
  async download(id, parent) {
    const res = await this.request('/v1/jobs/' + encodeURIComponent(id) + '/result');
    const temp = await mkdtemp(path.join(parent, '.recast-download-'));
    const dest = path.join(parent, 'recast-' + id);
    try { await extractProject(Readable.fromWeb(res.body), temp); await rename(temp, dest); }
    catch (error) { await rm(temp, { recursive: true, force: true }); throw error; }
    return dest;
  }
}
