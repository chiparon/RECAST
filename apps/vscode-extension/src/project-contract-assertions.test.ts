import { describe, expect, it } from 'vitest';
import { inspectContractAssertions } from './project-contract-assertions';

describe('generated test assertion citations', () => {
  it('pairs Python multiline and context manager assertions with closing-line citations', () => {
    const result = inspectContractAssertions('test_contract.py', [
      'def test_contract():',
      '    """assert False # REQ[90]"""',
      '    assert (',
      '        calculate() == 14',
      '    )  # REQ[17, 23]',
      '    with pytest.raises(',
      '        ValueError',
      '    ) as failure:  # REQ[24]',
      '        calculate("invalid")',
      '    self.assertEqual(str(failure.value), "invalid")  # REQ[25]',
    ].join('\r\n'));
    expect(result.errors).toEqual([]);
    expect(result.assertions.map(({ line, endLine, requirementIds }) => ({ line, endLine, requirementIds }))).toEqual([
      { line: 3, endLine: 5, requirementIds: [17, 23] },
      { line: 6, endLine: 8, requirementIds: [24] },
      { line: 10, endLine: 10, requirementIds: [25] },
    ]);
  });

  it.each([
    ['contract.test.ts', "test('net', async () => { await expect(total()).resolves.toBe(7); // REQ[1]\n});"],
    ['contract.test.js', "test('net', () => { assert.strictEqual(total(), 7); // REQ[1]\n});"],
    ['ContractTest.java', 'class ContractTest { void testNet(){ Assertions.assertEquals(7, total()); // REQ[1]\n}}'],
    ['ContractTest.cs', 'class ContractTest { void TestNet(){ Assert.That(total(), Is.EqualTo(7)); // REQ[1]\n}}'],
    ['ContractTest.cs', 'class ContractTest { void TestNet(){ var error = Assert.Throws<ArgumentException>(() => total()); // REQ[1]\n}}'],
    ['contract_test.c', 'int main(){ assert(total() == 7); // REQ[1]\n}'],
    ['contract_test.cpp', 'int main(){ EXPECT_EQ(total(), 7); // REQ[1]\n}'],
    ['contract_test.go', 'package contract\nfunc TestNet(t *testing.T) { if total() != 7 { t.Fatal("total"); // REQ[1]\n} }'],
    ['contract_test.rs', 'fn test_net() { assert_eq!(total(), 7); // REQ[1]\n}'],
  ])('recognizes conventional assertions in %s', (file, source) => {
    const result = inspectContractAssertions(file, source);
    expect(result.errors).toEqual([]);
    expect(result.assertions.map(assertion => assertion.requirementIds)).toEqual([[1]]);
  });

  it('rejects citations detached from an assertion and comments only mentioned inside strings', () => {
    const result = inspectContractAssertions('contract.test.ts', [
      'const fake = "expect(1).toBe(2); // REQ[90]";',
      'expect.assertions(1); // REQ[1]',
      'const actual = total(); // REQ[2]',
      'expect(actual).toBe(7);',
      '// REQ[3]',
    ].join('\n'));
    expect(result.assertions).toEqual([{ line: 4, endLine: 4, source: 'expect(actual).toBe(7);', requirementIds: [], exactPredicate: true }]);
    expect(result.errors).toHaveLength(4);
  });

  it('requires each assertion to have its own line and distinct safe integer IDs', () => {
    const source = [
      'def test_contract():',
      '    assert first(); assert second() # REQ[1]',
      '    assert third() # REQ[2, 2]',
      '    assert fourth() # REQ[99999999999999999999]',
      '    assert fifth() # REQ[0]',
    ].join('\n');
    const result = inspectContractAssertions('test_contract.py', source);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('multiple assertions'),
      expect.stringContaining('invalid assertion citation'),
    ]));
    expect(result.assertions.map(assertion => assertion.requirementIds)).toEqual([[], [], [], [], []]);
  });

  it('does not count a pytest raises factory that is never used as an assertion', () => {
    const result = inspectContractAssertions('test_contract.py', [
      'def test_contract():',
      '    unused = pytest.raises(ValueError, match="invalid") # REQ[1]',
      '    with (',
      '        pytest.raises(ValueError)',
      '    ): # REQ[2]',
      '        calculate("invalid")',
    ].join('\n'));
    expect(result.assertions.map(assertion => assertion.requirementIds)).toEqual([[2]]);
    expect(result.errors).toHaveLength(1);
  });

  it('requires a cited prerequisite for a mandatory match before consuming it', () => {
    const result = inspectContractAssertions('test_records.py', [
      'def test_records():',
      '    match = next(record for record in records() if record.active)',
      '    assert match.value == 7 # REQ[1]',
    ].join('\n'));
    expect(result.errors).toEqual([expect.stringContaining('next() can exhaust this filtered search')]);
  });

  it('accepts a materialized check before selection, a search with a default, and protocol iteration', () => {
    const result = inspectContractAssertions('test_records.py', [
      'def test_records():',
      '    matches = [record for record in records() if record.active]',
      '    assert matches # REQ[1]',
      '    assert matches[0].value == 7 # REQ[2]',
      '    optional = next((record for record in records() if record.active), None)',
      '    iterator = iter(matches)',
      '    assert next(iterator) == optional # REQ[3]',
    ].join('\n'));
    expect(result.errors).toEqual([]);
  });

  it('fails closed for unsupported languages and syntax errors', () => {
    expect(inspectContractAssertions('test.rb', 'assert total() == 7 # REQ[1]').errors[0]).toContain('unsupported');
    expect(inspectContractAssertions('contract.test.ts', 'expect(total().toBe(7); // REQ[1]').errors[0]).toContain('cannot parse');
  });
});
