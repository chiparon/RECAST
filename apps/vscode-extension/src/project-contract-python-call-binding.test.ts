import { expect, it } from 'vitest';
import { documentedPythonCallBindings, pythonRepositoryCallBinding } from './project-contract-python-call-binding';

const publicInterfaces = [
  'src/widget/__init__.py · open_widget · def open_widget():',
  'src/widget/scanner.py · scan · def scan(source):',
  'src/widget/scanner.py · Scanner.scan · def scan(self, source):',
  'src/widget/command.py · launch · def launch(argv=None):',
  'src/widget/util.py · reset · def reset():',
];
const requirement = [
  '### Scanner',
  'Use `from widget.scanner import scan`.',
  '### Facade',
  'Use `from widget import reset` on a fresh instance.',
  '### Launcher',
  '**Function**: Main entry point for the widget-tool command-line tool.',
  '**Import Path**: `from widget.command import launch`',
  '```bash',
  'widget-tool input.txt -c upper',
  'widget-tool input.txt --encoding=utf-8',
  'unrelated-tool --change-case',
  '```',
].join('\n');
const inspect = pythonRepositoryCallBinding({ publicInterfaces, requirement });

it('finds an imported repository API called through an unsupported package path', () => {
  expect(inspect('test_contract.py', 'import widget\nassert list(widget.scan("input"))')).toEqual([
    expect.stringContaining('test_contract.py:2: No public binding supports widget.scan(). The supplied interface specifies widget.scanner.scan.'),
  ]);
  expect(inspect('test_contract.py', [
    'def test_scanning():',
    '    from widget.fabricated import scan as inspect_text',
    '    assert inspect_text("input")',
  ].join('\n'))).toEqual([expect.stringContaining('widget.fabricated.scan()')]);
});

it('allows declarations, documented re-exports, third-party modules and ambiguous receiver bindings', () => {
  expect(inspect('test_contract.py', [
    'import widget as w',
    'from widget import scanner as s',
    'from other import scan',
    'assert w.open_widget()',
    'assert s.scan("input")',
    'assert w.reset()',
    'assert scan("input")',
    'assert w.CustomScanner.scan("input")',
  ].join('\n'))).toEqual([]);
  expect(inspect('test_contract.py', 'import widget\ndef test_scanner(widget):\n    assert widget.scan("input")')).toEqual([]);
  expect(inspect('test_contract.js', 'import widget\nassert widget.scan("input")')).toEqual([]);
});

it('rejects an invented literal option only at a documented CLI entry point', () => {
  const preamble = 'from widget.command import launch as run\n';
  expect(inspect('test_cli.py', preamble + 'assert run(["-", "--keyword-case", "upper"]) == 0')).toEqual([
    expect.stringContaining('test_cli.py:2: No public evidence supports the literal option --keyword-case for widget.command.launch()'),
  ]);
  expect(inspect('test_cli.py', preamble + 'assert run(["--change-case"]) == 0')).toEqual([
    expect.stringContaining('No public evidence supports the literal option --change-case'),
  ]);
  expect(inspect('test_cli.py', preamble + 'assert run(argv=("-", "-c", "upper", "--encoding=utf-8")) == 0')).toEqual([]);
  expect(inspect('test_cli.py', preamble + 'assert run(["--", "--keyword-case"]) == 0')).toEqual([]);
  expect(inspect('test_cli.py', preamble + 'assert run(options) == 0')).toEqual([]);
  expect(inspect('test_cli.py', preamble + 'with pytest.raises(SystemExit):\n    run(["--keyword-case"])')).toEqual([]);
  expect(inspect('test_cli.py', 'from widget.scanner import scan\nassert scan(["--keyword-case"])')).toEqual([]);
});

it('binds documented facade aliases and factories using only the example that imports them', () => {
  const sourceFiles = ['src/widget/__init__.py', 'src/widget/decorators.py', 'src/widget/config.py'];
  const publicInterfaces = [
    'src/widget/__init__.py · __getattr__ · def __getattr__(name):',
    'src/widget/__init__.py · Configuration · from widget.config import Configuration',
    'src/widget/decorators.py · command · def command():',
    'src/widget/decorators.py · hidden · def hidden():',
  ];
  const examples = [
    '```python', 'import widget as api', '@api.command()', 'def run():', '    pass', '```',
    '```python', 'from widget.config import (', '    Configuration as Config,', ')',
    'instance = Config()', '```',
    '```python', 'import upstream as api', 'api.hidden()', '```',
  ].join('\n');
  const documentedCallBindings = documentedPythonCallBindings([examples, examples], sourceFiles);
  expect(documentedCallBindings).toEqual(['widget.command', 'widget.config.Configuration']);
  const inspect = pythonRepositoryCallBinding({ publicInterfaces, sourceFiles, requirement: 'Public Widget API.', documentedCallBindings });
  expect(inspect('test_api.py', 'import widget\nwidget.command()')).toEqual([]);
  expect(inspect('test_api.py', 'from widget.config import Configuration\nConfiguration()')).toEqual([]);
  expect(inspect('test_api.py', 'import widget\nwidget.hidden()')).toEqual([expect.stringContaining('widget.hidden()')]);
});

it('does not infer calls from unrelated aliases, local replacements, or ordinary prose', () => {
  const sourceFiles = ['src/widget/__init__.py'];
  const document = [
    'Never invoke widget.from_prose() or type from widget import unsupported.',
    '```python', 'import widget as api', 'import widget as other', 'other.supported()', '```',
    '```python', 'api.outside()', '```',
    '```python', 'import third_party.widget as api', 'api.external()', '```',
    '```python', 'import widget as api', 'import third_party.widget as api', 'api.ambiguous()', '```',
    '```python', 'import widget as api', 'def scope(api):', '    api.shadowed()', '```',
  ].join('\n');
  expect(documentedPythonCallBindings([document], sourceFiles)).toEqual(['widget.supported']);
});
