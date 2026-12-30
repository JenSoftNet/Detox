const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { componentsFromSbom, componentsOf, licenseEntry, licensesOf, parseLock, sameComponents, toSbom } = require('./components.cjs');

const ws = { name: 'ws', version: '8.23.2', license: 'MIT', resolution: 'ws@npm:8.23.2', checksum: '10/aa' };
const scoped = { name: '@scope/lib', version: '1.0.0', license: 'Apache-2.0 OR MIT', resolution: '@scope/lib@npm:1.0.0', checksum: '10/bb' };

test('the component list round-trips through its CycloneDX document', () => {
  const document = toSbom([scoped, ws], { name: 'pkg', version: '1.0.0' });
  assert.equal(document.bomFormat, 'CycloneDX');
  assert.equal(document.serialNumber, undefined);
  assert.equal(document.metadata.timestamp, undefined);
  assert.ok(sameComponents(componentsFromSbom(document), [ws, scoped]));
});

test('the document is the same for the same inputs', () => {
  const first = JSON.stringify(toSbom([ws, scoped], { name: 'pkg', version: '1.0.0' }));
  const second = JSON.stringify(toSbom([scoped, ws], { name: 'pkg', version: '1.0.0' }));
  assert.equal(first, second);
});

test('lists differ by version, license, resolution or checksum', () => {
  for (const change of [{ version: '8.23.3' }, { license: 'ISC' }, { resolution: 'ws@npm:8.23.3' }, { checksum: '10/cc' }]) {
    assert.equal(sameComponents([ws], [{ ...ws, ...change }]), false);
  }
  assert.equal(sameComponents([ws], [ws, scoped]), false);
  assert.equal(sameComponents([ws, scoped], [scoped, ws]), true);
});

test('a document that is not a CycloneDX 1.5 list is refused', () => {
  assert.throws(() => componentsFromSbom({}), /CycloneDX/);
  assert.throws(() => componentsFromSbom({ bomFormat: 'CycloneDX', specVersion: '1.4', components: [] }), /CycloneDX/);
  assert.throws(() => componentsFromSbom(null), /CycloneDX/);
});

test('components come from the metafile inputs, the lockfile and the installed manifests', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'components-test-'));
  try {
    fs.mkdirSync(path.join(root, 'node_modules', 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'node_modules', 'lib', 'package.json'),
      '{"name":"lib","version":"1.2.3","license":"MIT"}'
    );
    fs.writeFileSync(
      path.join(root, 'yarn.lock'),
      ['__metadata:', '  version: 8', '', '"lib@npm:^1.0.0":', '  version: 1.2.3', '  resolution: "lib@npm:1.2.3"', '  checksum: 10/abc', ''].join('\n')
    );
    const metafile = { inputs: { 'node_modules/lib/index.js': {} } };
    assert.deepEqual(componentsOf([metafile], [], root), [
      { name: 'lib', version: '1.2.3', license: 'MIT', resolution: 'lib@npm:1.2.3', checksum: '10/abc' },
    ]);
    fs.writeFileSync(path.join(root, 'yarn.lock'), '__metadata:\n  version: 8\n');
    assert.throws(() => componentsOf([metafile], [], root), /yarn.lock has no entry for lib@1.2.3/);
    fs.writeFileSync(path.join(root, 'yarn.lock'), '"lib@npm:^1.0.0":\n  resolution: "lib@npm:1.2.3"\n');
    assert.throws(() => componentsOf([metafile], [], root), /no checksum/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseLock reads resolution and checksum of each block', () => {
  assert.deepEqual(parseLock('"a@npm:1":\n  resolution: "a@npm:1.0.0"\n  checksum: 10/x\n\n"b@npm:1":\n  resolution: "b@npm:1.0.0"\n'), [
    { resolution: 'a@npm:1.0.0', checksum: '10/x' },
    { resolution: 'b@npm:1.0.0', checksum: undefined },
  ]);
});

test('a license is an SPDX id only when it is a known id', () => {
  assert.deepEqual(licenseEntry('MIT'), { license: { id: 'MIT' } });
  assert.deepEqual(licenseEntry('BSD'), { license: { name: 'BSD' } });
  assert.deepEqual(licenseEntry('(MIT OR Apache-2.0)'), { expression: '(MIT OR Apache-2.0)' });
  assert.deepEqual(licenseEntry('MIT OR Custom-1.0'), { license: { name: 'MIT OR Custom-1.0' } });
});

test('license texts come from the license files or the README of the bundled packages', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-licenses-'));
  try {
    const install = (name, files) => {
      const dir = path.join(root, 'node_modules', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: 'MIT' }));
      for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    };
    install('a', { LICENSE: 'Copyright A\n', 'README.md': '## License\n\nsee LICENSE\n' });
    install('b', { 'README.md': '# b\n\n## License\n\nCopyright B\nPermission B\n\n## Other\n\ntext\n' });
    install('c', { 'README.md': '# c\n' });
    const metafile = (...names) => ({ inputs: Object.fromEntries(names.map((name) => [`node_modules/${name}/index.js`, {}])) });
    const text = licensesOf([metafile('b', 'a')], root, []);
    assert.ok(text.indexOf('a@1.0.0') < text.indexOf('Copyright A'));
    assert.ok(text.indexOf('Copyright A') < text.indexOf('b@1.0.0'));
    assert.match(text, /Copyright B\nPermission B\n$/);
    assert.doesNotMatch(text, /see LICENSE|Other/);
    install('d', { LICENSE: 'Copyright D\n' });
    install('@types/d', { LICENSE: 'Copyright D types\n' });
    assert.match(licensesOf([], root, ['d']), /Copyright D types\n$/);
    assert.throws(() => licensesOf([metafile('c')], root, []), /has no license text/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** The license text of a package that holds the given files; a `{ link }` value makes a symlink. */
function licenseTextFor(files, license = 'MIT') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'detox-license-'));
  try {
    const dir = path.join(root, 'node_modules', 'lib');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', license }));
    for (const [file, value] of Object.entries(files)) {
      if (typeof value === 'string') fs.writeFileSync(path.join(dir, file), value);
      else fs.symlinkSync(value.link, path.join(dir, file));
    }
    const text = licensesOf([{ inputs: { 'node_modules/lib/index.js': {} } }], root, []);
    return text.slice(text.lastIndexOf(`${'='.repeat(80)}\n\n`) + 82);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const notice = 'Copyright L\nPermission L';
const readme = (body) => ({ 'README.md': `# lib\n\n## License\n\n${body}\n` });

test('the licenses of the included packages are on the allowed list', () => {
  for (const license of ['Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MIT']) {
    assert.equal(licenseTextFor({ LICENSE: 'text\n' }, license), 'text\n');
  }
  for (const license of ['GPL-3.0-only', 'MPL-2.0', 'MIT AND GPL-2.0-only', null]) {
    assert.throws(() => licenseTextFor({ LICENSE: 'text\n' }, license), /outside the allowed list/);
  }
});

test('a license source is a regular file', () => {
  for (const name of ['LICENSE', 'README.md']) {
    assert.throws(() => licenseTextFor({ [name]: { link: 'package.json' } }), /is not a regular file/);
  }
});

test('license file names have no extension, .md or .txt', () => {
  for (const name of ['LICENSE', 'licence.md', 'COPYING.txt', 'NOTICE', 'LICENSE-MIT']) {
    assert.equal(licenseTextFor({ [name]: 'Copyright F\n' }), 'Copyright F\n');
  }
  for (const name of ['LICENSE.js', 'license.json', 'NOTICE.html', 'LICENSE-checker.js']) {
    assert.equal(licenseTextFor({ [name]: 'code', ...readme(notice) }), `${notice}\n`);
  }
});

test('an empty license file is refused', () => {
  assert.throws(() => licenseTextFor({ LICENSE: ' \n' }), /is empty/);
});

test('the README section ends at a heading of any level', () => {
  for (let level = 1; level <= 6; level += 1) {
    assert.equal(licenseTextFor(readme(`${notice}\n\n${'#'.repeat(level)} Next\n\ntext`)), `${notice}\n`);
  }
});

test('a line in a fenced code block does not end the README section', () => {
  for (const fence of ['```', '~~~~']) {
    const body = `${notice}\n\n${fence}sh\n# comment\n${fence}`;
    assert.equal(licenseTextFor(readme(`${body}\n\n## Next`)), `${body}\n`);
  }
});

test('a README section without a copyright and permission notice is refused', () => {
  for (const body of ['MIT', 'Copyright L', 'Permission L']) {
    assert.throws(() => licenseTextFor(readme(body)), /no copyright and permission notice/);
  }
});
