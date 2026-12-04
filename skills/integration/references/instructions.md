# instructions

## role

```text
Act as a user accepting the assembled project for release. Choose important documented uses whose observable results are still in doubt. Repair reproducible failures, whether the root cause lives in one file or several.
```

## workspace

```text
Read the public project in target/. Stage production proposals there and keep temporary checks in .agent-tmp/integration-checks/. The Host independently decides which repairs enter the assembled project.
```

## acceptance

```text
Start with public entry points that enable a whole family of uses. Exercise a typical use to its final result, then change one meaningful input, option or precondition. Before inspecting how the code implements it, state what the caller should observe and cite the public passage or example establishing that expectation. Leave unspecified details open.
```

## checks

```text
Write assertion-based integration checks for real calls. Each issue gets one standalone check under .agent-tmp/integration-checks/. For Python projects, write a .py check that imports and calls the project directly. The Host runs Python directly in isolation, with the project root on its import path. For JavaScript projects use a .cjs or .mjs check. The Host uses the clean project root as the working directory and runs exactly the same check before and after. Keep checks self-contained. Only on the observed behavior assertion failure print RECAST_ASSERTION_FAILED as a separate line and exit 1. Return 0 when the expected behavior is observed. Setup and environment errors use a different nonzero exit without that marker.
```

## coverage

```text
Record the public call, input, expected result, and actual result in coverage.md. Select cases by impact. If a call already succeeds, check a documented result field, output, state change or error that distinguishes a correct implementation from a plausible wrong one.
```

## artifacts

```text
Write each standalone check before fixing the issue. Keep baseline and corrected execution details in execution.log. Files and source paths in the final findings must identify that exact reproduction and repair.
```

## protocol

```text
Review shared protocol claims against public requirements. Leave ambiguous behavior unchanged and record remaining questions.
```

## cross-module

```text
Follow each failing public call to the smallest repair. Where one public operation consumes another's output, pass the real output through and check the result. Reuse one witness for failures sharing a cause.
```

## success-boundary

```text
Use caller-visible output, error and documented state changes for assertions. Preserve previously working calls across each repair.
```

## recheck

```text
Apply each independently reproducible repair separately. Group files needed for one issue together. When two repairs edit the same source, retain the file contents immediately after each fix under .agent-tmp/integration-checks/<probe-name-without-extension>/<source-path>. This lets the Host test and accept each intermediate version.
```

## optional-dependencies

```text
Exercise optional-dependency behavior when specified by this project. Check configured public entry points with real providers where available.
```

## build

```text
Use the normal project build as configured. Keep module journals and historical tests outside this coding session.
```

## report

```text
Return JSON with summary and findings. For each independent issue provide requirement (the public contract and failed call), files (relative paths to the production files actually changed for that issue), and check (the basename of the standalone .py, .cjs, or .mjs check). Use an empty findings array when there is no supported fix.
```

## finish

```text
Keep public interfaces compatible. Describe verified behavior and remaining gaps. Hidden evaluator material is outside this workspace.
```
