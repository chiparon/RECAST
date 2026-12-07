import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { createJobServer } from './job-server.mjs';

const root = path.resolve(process.env.RECAST_SERVER_HOME || path.join(homedir(), '.config', 'recast-server'));
const file = path.join(root, 'server.json');
const defaults = { host: '0.0.0.0', port: 30004, history: [], provider: 'deepseek',
  apiBase: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash', users: {} };
async function load() {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { ...defaults, users: {} }; throw error; }
}
async function save(config) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(config, null, 2), { mode: 0o600 });
  await rename(temp, file);
}
function token() { return randomBytes(32).toString('base64url'); }
async function configure() {
  const config = await load();
  let silent = false;
  const output = new Writable({ write(chunk, encoding, next) { if (!silent) process.stdout.write(chunk); next(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
  async function ask(label, initial) {
    return (await rl.question(label + (initial ? ' [' + initial + ']' : '') + ' › ')).trim() || initial;
  }
  try {
    console.log('RECAST · 服务端配置');
    config.apiBase = await ask('模型 API 地址', config.apiBase);
    config.provider = new URL(config.apiBase).hostname === 'api.deepseek.com' ? 'deepseek' : 'custom';
    config.model = await ask('模型名称', config.model);
    process.stdout.write('模型 API Key（输入隐藏，回车保留） › ');
    silent = true;
    try { config.apiKey = (await rl.question('')).trim() || config.apiKey; } finally { silent = false; console.log(); }
    if (!config.apiKey && !process.env.RECAST_MODEL_API_KEY) throw Error('请配置模型 API Key。');
    config.port = Number(await ask('服务端口', String(config.port)));
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw Error('服务端口无效。');
    console.log('历史仓路径一行一个。回车结束；直接回车保留已有配置，输入 - 清空。');
    if (config.history.length) console.log(config.history.join('\n'));
    const paths = [];
    for (;;) {
      const item = (await rl.question('仓库 › ')).trim();
      if (!item) break;
      if (item === '-' && !paths.length) { config.history = []; break; }
      const absolute = await realpath(path.resolve(item));
      if (!(await stat(absolute)).isDirectory()) throw Error('仓库应为目录。');
      paths.push(absolute);
    }
    if (paths.length) config.history = [...new Set(paths)];
    if (!Object.keys(config.users).length) {
      config.users.default = token();
      console.log('首个插件连接令牌，请保存：' + config.users.default);
    }
    await save(config); console.log('配置已保存到 ' + file);
  } finally { rl.close(); }
}
function worker(config, job) {
  return new Promise((resolve, reject) => {
    if (job.signal.aborted) return reject(job.signal.reason);
    const child = fork(path.join(__dirname, 'project-worker.cjs'), [], { cwd: job.directory, stdio: ['ignore','ignore','pipe','ipc'] });
    let terminal, timer, diagnostic = '';
    child.stderr.on('data', data => { diagnostic = (diagnostic + data.toString()).slice(-1500); });
    const cancel = () => {
      if (child.connected) child.send({ type: 'cancel' }, () => {});
      timer = setTimeout(() => child.kill(), 5000); timer.unref();
    };
    job.signal.addEventListener('abort', cancel, { once: true });
    child.on('message', msg => {
      if (msg.type === 'progress') job.update(msg.stage, msg.message);
      else if (msg.type === 'done' || msg.type === 'error') terminal = msg;
    });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer); job.signal.removeEventListener('abort', cancel);
      if (terminal?.type === 'done' && code === 0) resolve();
      else reject(Error(terminal?.message || ('任务进程退出 ' + code + ' ' + diagnostic.replaceAll(config.apiKey, '[redacted]'))));
    });
    const { history, provider, apiBase, model, apiKey } = config;
    child.send({ directory: job.directory, name: job.name, requirement: job.requirement, historyOnly: job.historyOnly,
      config: { history, provider, apiBase, model, apiKey } });
  });
}
async function serve() {
  const config = await load();
  config.apiKey = process.env.RECAST_MODEL_API_KEY || config.apiKey;
  if (!config.apiKey || !Object.keys(config.users).length) throw Error('先执行 configure 配置模型和连接令牌。');
  await access(path.join(__dirname, 'project-worker.cjs'));
  const directory = path.join(root, 'jobs');
  const controller = new AbortController();
  let historyReady = Promise.resolve(), indexing = false;
  async function execute(job) {
    if (indexing) job.update('indexing', '等待共享历史仓完成索引');
    const { signal } = job;
    signal.throwIfAborted();
    let abort;
    const cancellation = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try { await Promise.race([historyReady, cancellation]); }
    finally { signal.removeEventListener('abort', abort); }
    return worker(config, job);
  }
  const server = await createJobServer({ directory, users: async () => (await load()).users, execute, log: value => console.log(value) });
  async function stop() { controller.abort(); await server.close(); }
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  async function indexHistory() {
    let tick = 0;
    const spin = process.stderr.isTTY && setInterval(() => process.stderr.write('\r' + ['⠋','⠙','⠹','⠸'][tick++ % 4] + ' 准备共享历史仓…'), 125);
    try { await worker(config, { directory: root, signal: controller.signal, name: '共享历史仓', requirement: '',
      historyOnly: true, update: (_stage, text) => { if (!spin) console.log(text); } }); }
    finally { if (spin) { clearInterval(spin); process.stderr.write('\r\x1b[K'); } }
  }
  if (controller.signal.aborted) return;
  await new Promise((resolve, reject) => { server.api.once('error', reject); server.api.listen(config.port, config.host, resolve); });
  const addresses = config.host === '0.0.0.0' ? Object.values(networkInterfaces()).flat().filter(ip => ip?.family === 'IPv4').map(ip => ip.address) : [config.host];
  console.log('RECAST 服务已就绪 · ' + addresses.map(host => 'http://' + host + ':' + server.api.address().port).join('  '));
  if (config.history.length) {
    indexing = true;
    historyReady = indexHistory().finally(() => { indexing = false; });
    void historyReady.catch(error => { if (!controller.signal.aborted) console.error('历史仓索引失败：' + error.message); });
  }
}
async function main() {
  const [command = 'serve', name] = process.argv.slice(2);
  if (command === 'configure') return configure();
  if (command === 'serve') return serve();
  if (command === 'user' && name && /^[\p{L}\p{N}_.-]+$/u.test(name) && !Object.hasOwn(Object.prototype, name)) {
    const config = await load();
    config.users[name] ||= token(); await save(config);
    console.log(name + ' 的插件连接令牌：' + config.users[name]); return;
  }
  console.log('RECAST 服务端\n  configure    交互配置 API、端口和历史仓\n  user <名称>  获取此用户的插件令牌\n  serve        启动服务，持续接收任务');
  if (!['--help','-h','help'].includes(command)) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
