import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';
import { createVSIX } from '@vscode/vsce';

const root = fileURLToPath(new URL('.', import.meta.url));
const dist = path.join(root, 'dist');
await mkdir(dist, { recursive: true });
const stage = await mkdtemp(path.join(dist, 'remote-client-'));
try {
  const source = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const allowed = new Set(['forexplore.showPanel','forexplore.connectProjectServer','forexplore.remoteSubmit','forexplore.remoteProjects']);
  const manifest = { name: source.name, displayName: 'RECAST 远程工作台', version: source.version, publisher: source.publisher,
    license: source.license, engines: source.engines, repository: source.repository, icon: source.icon, categories: source.categories,
    main: './client.cjs', extensionKind: ['ui'], activationEvents: ['onView:forexplore.launcher'],
    contributes: { viewsContainers: source.contributes.viewsContainers, views: source.contributes.views,
      viewsWelcome: [{ view: 'forexplore.launcher', contents: '[打开远程工作台](command:forexplore.showPanel)\n[连接项目服务器](command:forexplore.connectProjectServer)' }],
      commands: source.contributes.commands.filter(command => allowed.has(command.command)),
      configuration: { title: 'RECAST', properties: { 'forexplore.projectServerUrl': source.contributes.configuration.properties['forexplore.projectServerUrl'] } } } };
  await writeFile(path.join(stage,'package.json'), JSON.stringify(manifest, null, 2));
  await cp(path.join(root, 'media'), path.join(stage, 'media'), { recursive: true });
  await cp(path.join(root,'../../LICENSE'), path.join(stage,'LICENSE'));
  await cp(path.join(root,'../../docs/project-server.zh-CN.md'), path.join(stage,'README.md'));
  await esbuild.build({ entryPoints: [path.join(root,'src/remote/client-extension.ts')], bundle: true,
    outfile: path.join(stage,'client.cjs'), platform: 'node', target: 'node20', format: 'cjs', external: ['vscode'] });
  const temp = path.join(stage, 'recast-client.vsix');
  process.chdir(stage);
  await createVSIX({ cwd: stage, packagePath: temp, dependencies: false, allowMissingRepository: true });
  await rename(temp, path.join(dist,'recast-client.vsix'));
  console.log(path.join(dist, 'recast-client.vsix'));
} finally { process.chdir(root); await rm(stage, { recursive: true, force: true }); }
