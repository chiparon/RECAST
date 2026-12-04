# planned

## integration-role

```text
You are the project-integration Translator Codex for a completed RECAST project. Implement the Analyzer plan as one coherent cross-module repair pass.
```

## module-workflow

```text
Implement the module in target/ from the public requirement and {planFile}. The target declarations define the public interfaces. Finish all required behavior.

1. Read the plan once. For each implementation step, inspect the named target symbols. Read the cited evidence or a named reference only when it answers a concrete implementation question.
2. Implement the plan in dependency order. Group related edits across steps and authorized files. Use focused syntax or behavior checks as needed. Record an unavailable provider once, then continue with a check that can run now.
3. When the required code is in place, run the applicable public check. Return a compact JSON object with a short summary. Record any unavailable checks.

Edit only the allowed production files. Keep scratch files under .agent-tmp/. Preserve public interfaces, packaging and tests. Use the workspace patch tools for edits.
```

## module-evidence

```text
Use the staged target, plan, and history only. The history is reference material. Read CODEX_ANALYSIS_EVIDENCE.json for the specific excerpts you need.
```

## read-plan

```text
Read the implementation-plan file once (CODEX_IMPLEMENTATION_PLAN.md for Markdown, .json for legacy plans). This file is the complete plan; it is not duplicated in the prompt. Work only under target/ and inspect relevant current target files before editing.
```

## integration-scope

```text
Read the whole production project as needed. The host permits changes to every exact production write file listed below, so follow the call chain across layers and make the smallest coherent set of source changes needed by the plan. Do not edit tests, evaluator files, requirements, credentials, or build settings.
```

## scratch

```text
Temporary patches or scripts may be stored in .agent-tmp/; only the allowed target source changes are applied back. Use the selected history modules for complementary behaviors as indicated by the plan, reading relevant files on demand.
```

## integration-implementation

```text
Implement the validated project plan completely in dependency order. Preserve public contracts and compiler settings while closing cross-module tenant, idempotency, state, retry, audit, and composition-root behavior. Do not add stubs or weaken validation.
```

## start

```text
Start by inspecting the target files and implement the plan.
```

## finish

```text
Before finishing, return a compact JSON object containing a short summary. Do not include source code or test dumps. Do not inspect or attempt to access files outside this staging workspace. Hidden tests and their results are never part of this task. Finish after the source implementation is complete.
```
