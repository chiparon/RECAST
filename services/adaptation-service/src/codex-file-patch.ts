// Embedded in the staging helper. The CLI only accepts Codex's patch syntax
// as an argument, so larger inputs are resolved against the staged files and
// passed to Git as one unified diff. Git performs the working-tree update.
export const codexFilePatchSource = String.raw`
function codexPatchToGitDiff(patch, root) {
  const sections = patch.split('\n');
  const files = new Map();
  const stage = fs.realpathSync(root);
  const section = /^\*\*\* (Add|Delete|Update) File: (.+)$/;
  let cursor = 1;

  function fileAt(name) {
    const absolute = path.resolve(stage, name);
    const relative = path.relative(stage, absolute);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('Patch path must be inside staging: ' + name);
    }
    const parts = relative.split(path.sep);
    let currentPath = stage;
    let stat;
    for (const part of parts) {
      currentPath = path.join(currentPath, part);
      stat = fs.lstatSync(currentPath, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new Error('Patch path traverses a symbolic link: ' + name);
      if (!stat) break;
    }
    const key = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if (files.has(key)) return files.get(key);
    if (stat && !stat.isFile()) throw new Error('Patch path is not a file: ' + name);
    const before = stat ? fs.readFileSync(absolute, 'utf8') : undefined;
    const file = { relative: parts.join('/'), before, after: before, mode: stat?.mode & 0o111 ? '100755' : '100644' };
    files.set(key, file);
    return file;
  }

  function matches(lines, expected, start, eof) {
    if (!expected.length) return lines.length;
    for (const normalize of [line => line, line => line.trimEnd(), line => line.trim()]) {
      const last = lines.length - expected.length;
      const same = index => expected.every((line, offset) => normalize(lines[index + offset]) === normalize(line));
      if (eof && last >= start && same(last)) return last;
      for (let index = start; index <= last; index++) if (same(index)) return index;
    }
    return -1;
  }

  while (cursor < sections.length - 1) {
    const [header, operation, name] = section.exec(sections[cursor++]) ?? [];
    if (!header) throw new Error('Invalid patch file header at line ' + cursor + '.');
    const file = fileAt(name);
    if (operation === 'Add') {
      if (file.after !== undefined) throw new Error('Patch cannot add an existing file: ' + name);
      const rows = [];
      while (sections[cursor]?.startsWith('+')) rows.push(sections[cursor++].slice(1));
      file.after = rows.length ? rows.join('\n') + '\n' : '';
      continue;
    }
    if (file.after === undefined) throw new Error('Patch file does not exist: ' + name);
    if (operation === 'Delete') {
      file.after = undefined;
      continue;
    }
    let destination = file;
    if (sections[cursor]?.startsWith('*** Move to: ')) {
      destination = fileAt(sections[cursor++].slice('*** Move to: '.length));
      if (destination !== file && destination.after !== undefined) throw new Error('Patch cannot move to an existing file: ' + destination.relative);
    }
    const newline = file.after.includes('\r\n') ? '\r\n' : '\n';
    const rows = file.after.replace(/\r\n/g, '\n').split('\n');
    if (rows.at(-1) === '') rows.pop();
    let offset = 0;
    while (cursor < sections.length - 1 && !section.test(sections[cursor])) {
      const anchor = sections[cursor] === '@@' ? '' : sections[cursor].startsWith('@@ ') ? sections[cursor].slice(3) : undefined;
      if (anchor !== undefined) cursor++;
      const removed = [], added = [];
      while (cursor < sections.length - 1) {
        const line = sections[cursor], kind = line[0];
        if (kind !== ' ' && kind !== '+' && kind !== '-' && line !== '') break;
        cursor++;
        if (kind !== '+') removed.push(line.slice(1));
        if (kind !== '-') added.push(line.slice(1));
      }
      if (!removed.length && !added.length) throw new Error('Invalid patch hunk at line ' + (cursor + 1) + '.');
      if (anchor) {
        offset = matches(rows, [anchor], offset, false);
        if (offset < 0) throw new Error('Failed to find patch anchor in ' + name + ': ' + anchor);
        offset++;
      }
      const eof = sections[cursor] === '*** End of File';
      if (eof) cursor++;
      const start = matches(rows, removed, offset, eof);
      if (start < 0) throw new Error('Failed to find expected lines in ' + name + ':\n' + removed.join('\n'));
      // Avoid spreading user-provided line arrays into a function argument list.
      const remaining = rows.splice(start);
      for (const line of added) rows.push(line);
      offset = rows.length;
      for (let index = removed.length; index < remaining.length; index++) rows.push(remaining[index]);
    }
    destination.after = rows.join(newline) + (rows.length ? newline : '');
    if (destination !== file) {
      destination.mode = file.mode;
      file.after = undefined;
    }
  }

  function quote(name) {
    return '"' + Array.from(Buffer.from(name), byte => byte >= 32 && byte < 127 && byte !== 34 && byte !== 92
      ? String.fromCharCode(byte) : '\\' + byte.toString(8).padStart(3, '0')).join('') + '"';
  }
  function diffRows(value, sign) {
    if (!value) return [];
    const rows = value.split('\n');
    const terminated = rows.at(-1) === '';
    if (terminated) rows.pop();
    return rows.map((line, index) => sign + line + (!terminated && index === rows.length - 1 ? '\n\\ No newline at end of file' : ''));
  }

  const diffs = [];
  for (const { relative, before, after, mode } of files.values()) {
    if (before === after) continue;
    const from = quote('a/' + relative), to = quote('b/' + relative);
    const removed = diffRows(before, '-'), added = diffRows(after, '+');
    diffs.push('diff --git ' + from + ' ' + to);
    if (before === undefined) diffs.push('new file mode ' + mode);
    if (after === undefined) diffs.push('deleted file mode ' + mode);
    if (removed.length || added.length) {
      diffs.push('--- ' + (before === undefined ? '/dev/null' : from), '+++ ' + (after === undefined ? '/dev/null' : to));
      diffs.push('@@ -' + (removed.length ? '1,' + removed.length : '0,0') + ' +' + (added.length ? '1,' + added.length : '0,0') + ' @@');
      diffs.push(removed.concat(added).join('\n'));
    }
  }
  return diffs.length ? diffs.join('\n') + '\n' : '';
}
`;
