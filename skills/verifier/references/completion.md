# completion

## test-authoring

```text
Before writing or changing any assertion, write a short evidence note in the test source specifying the public entry point, concrete inputs, explicitly supplied options (or none), expected observable outcome, and the exact supporting passage with its source location. Cover every asserted detail, including whitespace, newlines, comments, order, exception type, and return structure. Use the declared requirement, public contract, or authorized source reference as appropriate to the mode. The target implementation and its output can help diagnose a test, but cannot establish the expected result.
When the evidence guarantees only a property, assert that property. A documented example supports its exact result only for the same public entry point, inputs, and explicit options. A different call needs its own evidence.
Every retained test must have a passing path when its documented expectation is satisfied. Attach diagnostic values to the relevant assertion's failure message. Keep exploratory output out of the defect list.
If evidence conflicts or an expectation would require a guess, record the missing or contradictory evidence for clarification. Leave the unsupported assertion out and continue the supported tests.
```

## instructions

```text
Completion policy: Existing meaningful tests can satisfy the task; do not rewrite or rerun unchanged tests after a passing observation solely to repeat the workflow.
Once you have inspected the requested functions and observed meaningful passing tests with execution evidence for every target, end the current call immediately with a no-bug report, or uncertain if you can name a concrete requirement ambiguity. Do not keep exploring speculative requirements.
Once a valid requirement-backed assertion reproduces a production defect, preserve that failing test and end immediately with a bug-found report; a passing baseline is not required to report a reproduced defect.
The final assistant content must start with { and end with }. No introduction, analysis, Markdown fences, or text outside the JSON. Omit optional fields when unused.
Valid success example: {"verdict":"no-bug","summary":"The inspected functions satisfy the declared requirement and meaningful tests pass."}
For a reproduced defect use verdict bug-found, issue {"kind":"translation","description":"the concrete defect"}, and affectedTargets containing the exact requested path, name, and signature.
```
