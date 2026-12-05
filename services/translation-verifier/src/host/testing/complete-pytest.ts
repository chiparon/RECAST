// Resolve candidate sources inside Python, including under interpreter wrappers
// that map the working directory and do not forward the host's PYTHONPATH.
const projectPytest = `import os
import sys

root = os.getcwd()
src = os.path.join(root, "src")
sys.path[:0] = [root] + ([src] if os.path.isdir(src) else [])
import pytest
`;

export const ordinaryPytest = projectPytest + `sys.exit(pytest.main(sys.argv[1:]))`;

/** Keep the project's pytest configuration and reject incomplete execution of a frozen suite. */
export const completePytest = projectPytest + `
class CompleteSuite:
    def __init__(self):
        self.collected = set()
        self.executed = set()
        self.skipped = set()
        self.deselected = set()

    def pytest_itemcollected(self, item):
        self.collected.add(item.nodeid)

    def pytest_deselected(self, items):
        self.deselected.update(item.nodeid for item in items)

    def pytest_runtest_logreport(self, report):
        if report.skipped:
            self.skipped.add(report.nodeid)
        if report.when == "call":
            self.executed.add(report.nodeid)

suite = CompleteSuite()
status = pytest.main(sys.argv[1:], plugins=[suite])
missing = suite.deselected | suite.skipped | (suite.collected - suite.executed)
if missing:
    print("Frozen pytest cases were deselected, skipped, or did not execute:\\n" + "\\n".join(sorted(missing)), file=sys.stderr)
    sys.exit(pytest.ExitCode.INTERNAL_ERROR)
if suite.executed - suite.collected:
    print("Frozen pytest execution did not expose its complete collection to the Host.", file=sys.stderr)
    sys.exit(pytest.ExitCode.INTERNAL_ERROR)
sys.exit(status)`;
