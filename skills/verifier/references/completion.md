# completion

## test-authoring

```text
Read the entire supplied public specification for the assigned scope before choosing cases. For each candidate, state the applicable preconditions and the observable property guaranteed by the contract, or identify the documented example that specifies a concrete result. Check the rest of the specification for rules that apply to the same entry point, inputs, and options. Compare behavior semantically even when the wording differs. Preserve distinct conditional cases when their preconditions do not overlap; set aside an overlapping case when the applicable rules disagree without a stated resolution.
Choose the most informative supported cases. Prioritize central public guarantees, then documented boundaries, failure modes, or state changes that could fail independently. Combine examples that establish the same guarantee unless they exercise a materially different condition. For a project around 10,000 lines of code, a total in the double digits can be a reasonable scale when justified by the contract. This is a project-wide sizing heuristic, with no quota or per-file target. A thin or ambiguous specification may warrant very few cases.
Before writing or changing any assertion, write a short evidence note in the test source specifying the public entry point, concrete inputs, explicitly supplied options (or none), expected observable outcome, and the exact supporting passage with its source location. Cover every asserted detail, including whitespace, newlines, comments, order, exception type, and return structure. Use the declared requirement, public contract, or authorized source reference as appropriate to the mode. The target implementation and its output can help diagnose a test, but cannot establish the expected result.
When the evidence guarantees only a property, assert that property. Choose test inputs within its stated domain. A documented example supports its exact result only for the same public entry point, inputs, and explicit options. A different call needs its own evidence. A declared parameter type can establish the input representation; it cannot establish the result for that input or which default option applies.
Every retained test must have a passing path when its documented expectation is satisfied. Attach diagnostic values to the relevant assertion's failure message. Keep exploratory output out of the defect list.
If evidence conflicts or an expectation would require a guess, record the missing or contradictory evidence for clarification. Leave the unsupported assertion out and continue the supported tests. If the evidence still guarantees a weaker observable property, test that property alone.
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
