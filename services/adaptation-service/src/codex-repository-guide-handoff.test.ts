import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceRepositoryGuide, WorkspaceTranslationRequest } from "@forexplore/contracts";
import { expect, it } from "vitest";
import { CodexWorkspaceTranslationRuntime } from "./codex-workspace-translation-runtime";
import { validateWorkspaceTranslationRequest } from "./workspace-translation-agent";

const guides: WorkspaceRepositoryGuide[] = [
  { moduleId: "entry", moduleName: "Public Entry", sourceFiles: ["main.mjs"], status: "available",
    markdown: "Use the helper to normalize the returned value.\n" + "x".repeat(2000) + "\nUSE_HELPER_VALUE=42",
    sources: [{ repositoryId: "legacy", analysisRevision: "commit-1", moduleId: "historical-entry" }] },
  { moduleId: "helper", moduleName: "Private Helper", sourceFiles: ["helper.mjs"], status: "no-reference",
    markdown: "No transferable reference matched this helper." },
  { moduleId: "support", moduleName: "Support", sourceFiles: ["support.mjs"], status: "failed",
    markdown: "The Analyzer could not open the selected history." },
];

const request: WorkspaceTranslationRequest = {
  taskKind: "repository-implementation", spec: "Implement the public result.", sourceLanguage: "JavaScript", targetLanguage: "JavaScript",
  context: [], workspaceFiles: ["main.mjs", "helper.mjs", "support.mjs"], writeFiles: ["main.mjs", "helper.mjs", "support.mjs"],
  repositoryGuides: guides,
};

it("validates repository guide identities, production paths and provenance metadata", () => {
  expect(() => validateWorkspaceTranslationRequest(request)).not.toThrow();
  expect(() => validateWorkspaceTranslationRequest({ ...request, taskKind: "module" })).toThrow("repository implementation");
  expect(() => validateWorkspaceTranslationRequest({ ...request, repositoryGuides: [guides[0], guides[0]] })).toThrow("duplicate repository guide");
  expect(() => validateWorkspaceTranslationRequest({ ...request, repositoryGuides: [{ ...guides[0], sourceFiles: ["../outside"] }] })).toThrow("Invalid workspace-relative");
  expect(() => validateWorkspaceTranslationRequest({ ...request, repositoryGuides: [{ ...guides[0],
    sources: [{ ...guides[0]!.sources![0], root: "/hidden-history" }] }] })).toThrow("Invalid repository guide source");
});

it.each([false, true])("keeps repository guidance scoped and only publishes a checked candidate (fail build: %s)", async (failBuild) => {
  const root = await mkdtemp(join(tmpdir(), "codex-repository-guide-handoff-"));
  const tools = await mkdtemp(join(tmpdir(), "codex-repository-guide-cli-"));
  const cli = join(tools, "codex.mjs");
  const runtime = new CodexWorkspaceTranslationRuntime({ workspaceRoot: root, codexCommand: cli,
    compileCommand: { executable: process.execPath, args: failBuild
      ? ["-e", "console.error('build failure sentinel'); process.exit(1)"] : ["--check", "main.mjs"] },
    repositorySession: {}, maxModelTurns: 2 });
  try {
    await mkdir(join(root, "evaluation"));
    await mkdir(join(root, ".forexpore", "history-views", "old", "source"), { recursive: true });
    await writeFile(join(root, ".forexpore", "history-views", "old", "source", "original.mjs"), "HIDDEN_HISTORY_SOURCE");
    await writeFile(join(root, "evaluation", "original.mjs"), "HIDDEN_EVALUATION_SOURCE");
    await Promise.all(request.writeFiles.map(path => writeFile(join(root, path), "export const value = 0;")));
    await writeFile(cli, `import {createInterface} from 'node:readline';
import {existsSync} from 'node:fs';
if (!process.argv.includes('app-server') || existsSync('target') || existsSync('history-view')) process.exit(10);
const send = v => process.stdout.write(JSON.stringify(v)+'\\n');
const lines = createInterface({input:process.stdin});
let last=0;
let resumed=false;
const pending=new Map();
function call(tool,args) {
  const id='tool-'+ ++last;
  return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});send({id,method:'item/tool/call',params:{tool,arguments:args}})});
}
lines.on('line', line=>{
  const m=JSON.parse(line);
  if (!m.method && pending.has(m.id)) {
    const p=pending.get(m.id);pending.delete(m.id);
    const data=JSON.parse(m.result.contentItems[0].text);
    m.result.success?p.resolve(data):p.reject(Error(data.error));
    return;
  }
  if (m.method==='initialize') send({id:m.id,result:{}});
  if (m.method==='thread/start') {
    const flat=m.params.dynamicTools.filter(t=>t.type==='function');
    const repair=m.params.dynamicTools.find(t=>t.type==='namespace'&&t.name==='verifier');
    if(m.params.sandbox!=='read-only'||flat.length!==5||flat.some(t=>t.name==='run_tests')||!repair?.tools.some(t=>t.name==='run_tests'&&t.deferLoading)) process.exit(11);
    send({id:m.id,result:{thread:{id:'test-session'}}});
  }
  if (m.method==='thread/resume') {
    if(m.params.threadId!=='test-session')process.exit(14);
    resumed=true;
    send({id:m.id,result:{thread:{id:'test-session'}}});
  }
  if (m.method!=='turn/start')return;
  if(m.params.effort!=='high'||!m.params.input[0].text.includes(resumed?'build failure sentinel':'Use the helper to normalize'))process.exit(12);
  send({id:m.id,result:{turn:{id:'test-turn'}}});
  (async()=>{
    if('moduleTests' in await call('list_files',{})) throw Error('Unexpected test inventory');
    const guide=await call('read_file',{path:'CODEX_REPOSITORY_GUIDES.md'});
    if(!guide.content.includes('USE_HELPER_VALUE=42')||guide.content.includes('could not open'))throw Error('Guide mismatch');
    for (const name of ['evaluation/original.mjs','history-view/source/original.mjs']) {
      let blocked=false;try {await call('read_file',{path:name});}catch{blocked=true;} if(!blocked)throw Error('Leaked file');
    }
    for (const [name,content] of [['helper.mjs','export const value = 42;'],['main.mjs','export { value } from "./helper.mjs";']]) {
      const before=await call('read_file',{path:name});
      if(resumed&&before.content!==content)throw Error('Previous candidate missing');
      await call('write_file',{path:name,expectedHash:before.hash,content});
    }
    send({method:'item/completed',params:{item:{type:'agentMessage',text:'Implemented.'}}});
    send({method:'turn/completed',params:{turn:{status:'completed',id:'test-turn'}}});
  })().catch(()=>process.exit(13));
});
`);
    await chmod(cli, 0o755);
    const started = runtime.start({ ...request, historyView: { root: join(root, ".forexpore", "history-views", "old"),
      files: ["original.mjs"], repositoryId: "legacy", analysisRevision: "commit-1", moduleId: "historical-entry", manifestHash: "a".repeat(64) } });
    let result = runtime.get(started.id);
    for (let attempt = 0; attempt < 250 && !["completed", "failed"].includes(result.status); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      result = runtime.get(started.id);
    }
    if (failBuild) {
      expect(result.status, result.error).toBe("failed");
      expect(result.error).toContain("Public project compilation failed: build failure sentinel");
      expect(result.compilations.map(check => check.success)).toEqual([false, false]);
      expect(result.agent?.stages?.map(stage => stage.sessionId)).toEqual(["test-session", "test-session"]);
      expect(result.changes).toEqual([]);
      expect(await readFile(join(root, "helper.mjs"), "utf8")).toBe("export const value = 0;");
      return;
    }
    expect(result.status, result.error).toBe("completed");
    expect(result.request.repositoryGuides).toEqual(guides);
    expect(result.agent?.historyView).toBeUndefined();
    expect(result.agent?.stages?.map(stage => stage.stage)).toEqual(["translator"]);
    const translator = result.agent?.stages?.[0];
    expect(translator?.repositoryGuides).toMatchObject({ sha256: expect.stringMatching(/^[a-f0-9]{64}$/), available: 1, noReference: 1, failed: 1 });
    expect(translator?.projectTools).toMatchObject({entry:'app-server',reasoningEffort:'high',guideRead:true});
    expect(translator?.readFiles).toContain("CODEX_REPOSITORY_GUIDES.md");
    expect(translator?.readFiles).not.toContain("history-view/source/original.mjs");
    expect(await readFile(join(root, "helper.mjs"), "utf8")).toBe("export const value = 42;");
    expect(result.changes.map(change => change.path)).toEqual(["helper.mjs", "main.mjs"]);
  } finally {
    await runtime.shutdown();
    await Promise.all([rm(root, { recursive: true, force: true }), rm(tools, { recursive: true, force: true })]);
  }
});
