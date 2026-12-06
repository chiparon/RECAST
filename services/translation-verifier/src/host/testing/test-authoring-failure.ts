/** Recognize Python tests that collect diagnostics and then unconditionally fail to display them. */
export function isTestAuthoringFailure(testId: string, message: string | undefined): boolean {
  if (!message) return false;
  const lines = message.split(/\r?\n/);
  const marker = lines.findIndex(line => /^(?:>|&gt;)[ \t]/.test(line));
  if (marker < 0 || lines.slice(marker + 1).some(line => /^(?:>|&gt;)[ \t]/.test(line))) return false;
  const dump = /^(?:>|&gt;)([ \t]+)(?:raise AssertionError|pytest\.fail)\s*\(\s*(["'])\\n\2\.join\(([A-Za-z_]\w*)\)\s*\)\s*$/.exec(lines[marker]!);
  const captured = /^(?:>|&gt;)([ \t]+)assert False,\s*([A-Za-z_]\w*)\s*$/.exec(lines[marker]!);
  const failure = dump ?? captured;
  if (!failure) return false;
  const location = /^(.*\.py):\d+:\s+(AssertionError|Failed)\s*$/.exec(lines.at(-1)?.trim() ?? "");
  if (!location) return false;
  const [module, testName, extra] = testId.split("#");
  const path = location[1]!.replaceAll("\\", "/").replace(/^\.\//, "").slice(0, -3).replaceAll("/", ".");
  if (extra !== undefined || path !== module || !testName) return false;
  const framePattern = /^(\s*)def\s+(\w+)\s*\([^\n]*\)\s*(?:->[^:]+)?:\s*$/;
  let frameStart = marker - 1;
  while (frameStart >= 0 && !framePattern.test(lines[frameStart]!)) frameStart--;
  if (frameStart < 0) return false;
  const frame = framePattern.exec(lines[frameStart]!)!;
  if (frame[2] !== testName.split("[")[0]) return false;
  const body = lines.slice(frameStart + 1, marker);
  const bodyIndent = failure[1]!.length + 1;
  // The XML reader trims the start of the first traceback line but leaves the body indented.
  const frameIndent = frame[1]!.length || (frameStart === 1 ? 4 : 0);
  if (bodyIndent - frameIndent !== 4) return false;
  // An ordinary block for-loop may collect output. Reject any visible test rule
  // or early exit in its body and require the failure to be outside that loop.
  const trimmed = body.map(line => line.trim());
  if (trimmed.some(line => /^(?:if|elif|else|while|async|try|except|finally|with|match|case)\b/.test(line)
    || /(?:^|;\s*)(?:return|raise|assert|break|continue|yield)\b/.test(line)
    || /^for\b/.test(line) && !/^for\s+[^:]+:\s*(?:#.*)?$/.test(line)
    || /^(?:self\.assert\w*|pytest\.(?:fail|raises|skip|xfail))\s*\(/.test(line)
    || /^(?:\.\.\.|\[\.\.\.\])$/.test(line))) return false;
  const backtrace = lines.slice(marker + 1).some(line => /^E\s+(?:AssertionError|Failed):/.test(line));
  if (captured) {
    const output = captured[2]!;
    return backtrace && trimmed.filter(line => /^print\s*\(/.test(line)).length >= 2 &&
      trimmed.some(line => new RegExp('^' + output + '\\s*=\\s*capsys\\.readouterr\\(\\)\\.out$').test(line));
  }
  const output = dump![3]!;
  if (!trimmed.some(line => new RegExp("^" + output + "\\s*=\\s*\\[\\]$").test(line))) return false;
  const append = output + ".append";
  const aliases = trimmed.flatMap(line => {
    const assignment = /^([A-Za-z_]\w*)\s*=\s*(\w+\.append)$/.exec(line);
    return assignment?.[2] === append ? [assignment[1]!] : [];
  });
  const writes = trimmed.filter(line => [append, ...aliases].some(name => line.startsWith(name + "(")));
  return writes.length >= 2 && backtrace;
}
