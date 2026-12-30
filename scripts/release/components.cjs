#!/usr/bin/env node
/**
 * The third-party packages inlined into the published bundles, as data.
 *
 * The list comes from the esbuild metafiles of the build (see audit-bundled.cjs), so it is the set
 * of packages whose files went into `detox/dist`, plus the registry dependencies the published
 * manifest declares. Each entry carries the installed version, its license, and the resolution and
 * checksum that yarn.lock records for it.
 *
 * The build writes the list into the tarball as a CycloneDX 1.5 JSON document, `dist/sbom.cdx.json`.
 * The document has no serial number and no timestamp, so the same inputs give the same bytes.
 *
 * Next to it, the build writes `dist/THIRD-PARTY-LICENSES`: the license texts of the packages whose
 * files went into the bundles, and of the type packages inlined into the declaration bundles
 * (`TYPE_INLINES`), read from the installed packages.
 *
 *   node scripts/release/components.cjs write <file>   # writes <file> and THIRD-PARTY-LICENSES next to it; used by the release build and the prepack script of detox
 *   node scripts/release/components.cjs print          # the current list as JSON
 */
const fs = require('node:fs');
const path = require('node:path');
const { check } = require('./policy.cjs');
const { packageDirsOf, declaredPackages, buildMetafiles } = require('./audit-bundled.cjs');

const repoRoot = path.resolve(__dirname, '..', '..');
const SBOM_FILE = 'dist/sbom.cdx.json';
const LICENSES_FILE = 'dist/THIRD-PARTY-LICENSES';
/** The licenses of the third-party code the package may include. */
const ALLOWED_LICENSES = new Set(['Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MIT']);
// The libraries whose types scripts/build-types.js inlines into the declaration bundles.
const TYPE_INLINES = ['ws'];
const RESOLUTION = 'yarn:resolution';
const CHECKSUM = 'yarn:checksum';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** `{ resolution, checksum }` of every block of a yarn.lock (Berry format). */
function parseLock(text) {
  const entries = [];
  for (const block of text.split(/\n\n+/)) {
    const resolution = /^ {2}resolution: "?([^"\n]+)"?$/m.exec(block);
    if (!resolution) continue;
    entries.push({ resolution: resolution[1], checksum: /^ {2}checksum: (\S+)$/m.exec(block)?.[1] });
  }
  return entries;
}

function lockEntry(entries, { name, version }) {
  const entry = entries.find(
    (item) =>
      item.resolution === `${name}@npm:${version}` ||
      (item.resolution.startsWith(`${name}@patch:`) && item.resolution.includes(`npm%3A${version}#`))
  );
  check(entry, `yarn.lock has no entry for ${name}@${version}`);
  check(entry.checksum, `yarn.lock has no checksum for ${name}@${version}`);
  return entry;
}

function licenseOf(manifest) {
  if (typeof manifest.license === 'string') return manifest.license;
  if (typeof manifest.license?.type === 'string') return manifest.license.type;
  if (Array.isArray(manifest.licenses)) {
    const types = manifest.licenses.map((item) => (typeof item === 'string' ? item : item?.type)).filter(Boolean);
    if (types.length) return types.join(' OR ');
  }
  return 'NOASSERTION';
}

function compareComponents(a, b) {
  return `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`);
}

/** The components of the given metafiles and declared packages, with license and lock data. */
function componentsOf(metafiles, declared = [], root = repoRoot) {
  const found = new Map();
  for (const metafile of metafiles) {
    for (const dir of packageDirsOf(metafile)) {
      const manifest = readJson(path.join(root, dir, 'package.json'));
      found.set(`${manifest.name}@${manifest.version}`, manifest);
    }
  }
  for (const { name, version } of declared) {
    const manifest = readJson(path.join(root, 'detox', 'node_modules', name, 'package.json'));
    check(manifest.version === version, `Installed ${name} differs from the declared version`);
    found.set(`${name}@${version}`, manifest);
  }
  const entries = parseLock(fs.readFileSync(path.join(root, 'yarn.lock'), 'utf8'));
  return [...found.values()]
    .map((manifest) => {
      const entry = lockEntry(entries, manifest);
      return {
        name: manifest.name,
        version: manifest.version,
        license: licenseOf(manifest),
        resolution: entry.resolution,
        checksum: entry.checksum,
      };
    })
    .sort(compareComponents);
}

/** The text of a license source. The source is a regular file with text in it. */
function readLicenseSource(file) {
  check(fs.lstatSync(file).isFile(), `${file} is not a regular file`);
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
  check(text, `${file} is empty`);
  return text;
}

/**
 * The "## License" section of a Markdown text, up to the next heading of any level. A line in a
 * fenced code block is not a heading. The result is empty when there is no such section.
 */
function licenseSection(markdown) {
  const lines = [];
  let fence;
  let inside = false;
  for (const line of markdown.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    } else if (marker) {
      fence = marker[1];
    } else if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
      if (inside) break;
      inside = /^ {0,3}## +licen[cs]e[ #]*$/i.test(line);
      continue;
    }
    if (inside) lines.push(line);
  }
  return lines.join('\n').trim();
}

/**
 * The license text of an installed package: its license and notice files, or the
 * "License" section of its README for a package that ships no such file.
 */
function licenseTextOf(dir) {
  const read = (name) => readLicenseSource(path.join(dir, name));
  const names = fs.readdirSync(dir).sort();
  const files = names.filter((name) => /^(?:licen[cs]e|copying|notice)(?:-[\w-]+)?(?:\.(?:md|txt))?$/i.test(name));
  if (files.length) return files.map(read).join('\n\n');
  const readme = names.find((name) => /^readme(?:\.md|\.markdown)?$/i.test(name));
  const section = readme && licenseSection(read(readme));
  check(section, `${dir} has no license text`);
  check(/copyright|©/i.test(section) && /permission|permitted/i.test(section), `${dir} has no copyright and permission notice in its README`);
  return section;
}

/** The installed package that provides the types of a library: its `@types` package, or itself. */
function typePackageDir(name, root) {
  const types = path.join(root, 'node_modules', '@types', name.replace(/^@(.+)\//, '$1__'));
  return fs.existsSync(types) ? types : path.join(root, 'node_modules', name);
}

/** The text of THIRD-PARTY-LICENSES for the bundle inputs of the metafiles and the inlined types. */
function licensesOf(metafiles, root = repoRoot, typeInlines = TYPE_INLINES) {
  const dirs = metafiles.flatMap((metafile) => [...packageDirsOf(metafile)].map((dir) => path.join(root, dir)));
  dirs.push(...typeInlines.map((name) => typePackageDir(name, root)));
  const found = new Map();
  for (const dir of dirs) {
    const manifest = readJson(path.join(dir, 'package.json'));
    const { name, version } = manifest;
    const license = licenseOf(manifest);
    check(ALLOWED_LICENSES.has(license), `${name}@${version} has a license outside the allowed list: ${license}`);
    found.set(`${name}@${version}`, dir);
  }
  const sections = [...found.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => `${'='.repeat(80)}\n${id}\n${'='.repeat(80)}\n\n${licenseTextOf(found.get(id))}\n`);
  return ['Third-party software included in dist/.\n', ...sections].join('\n');
}

/** The components of the build in this checkout. Runs the build to learn its inputs. */
function currentComponents(root = repoRoot, metafiles = buildMetafiles()) {
  return componentsOf(metafiles, declaredPackages(root), root);
}

function purl({ name, version }) {
  return `pkg:npm/${name.replace(/^@/, '%40')}@${version}`;
}

// Licenses the SBOM names by SPDX id; any other text is recorded by name.
const SPDX_IDS = new Set([
  '0BSD',
  'Apache-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MPL-2.0',
  'Python-2.0',
  'Unlicense',
]);

function licenseEntry(license) {
  if (SPDX_IDS.has(license)) return { license: { id: license } };
  const ids = license.split(/[\s()]+/).filter((token) => token && !['OR', 'AND', 'WITH'].includes(token));
  if (/\s(?:OR|AND)\s/.test(license) && ids.every((id) => SPDX_IDS.has(id))) return { expression: license };
  return { license: { name: license } };
}

function toSbom(components, { name, version }) {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: { component: { type: 'library', name, version } },
    components: [...components].sort(compareComponents).map((item) => {
      const scope = item.name.startsWith('@') ? item.name.split('/')[0] : undefined;
      return {
        type: 'library',
        'bom-ref': purl(item),
        ...(scope ? { group: scope } : {}),
        name: scope ? item.name.slice(scope.length + 1) : item.name,
        version: item.version,
        purl: purl(item),
        licenses: [licenseEntry(item.license)],
        properties: [
          { name: RESOLUTION, value: item.resolution },
          { name: CHECKSUM, value: item.checksum },
        ],
      };
    }),
  };
}

/** The component list of a CycloneDX document written by `toSbom`. */
function componentsFromSbom(document) {
  check(
    document?.bomFormat === 'CycloneDX' && document.specVersion === '1.5' && Array.isArray(document.components),
    'The component list is not a CycloneDX 1.5 document'
  );
  return document.components
    .map((item) => {
      const property = (key) => item.properties?.find((entry) => entry.name === key)?.value;
      const license = item.licenses?.[0];
      return {
        name: item.group ? `${item.group}/${item.name}` : item.name,
        version: item.version,
        license: license?.expression ?? license?.license?.id ?? license?.license?.name,
        resolution: property(RESOLUTION),
        checksum: property(CHECKSUM),
      };
    })
    .sort(compareComponents);
}

const KEYS = ['name', 'version', 'license', 'resolution', 'checksum'];

function canonical(components) {
  return JSON.stringify([...components].sort(compareComponents).map((item) => KEYS.map((key) => item[key])));
}

function sameComponents(a, b) {
  return canonical(a) === canonical(b);
}

function main(argv) {
  if (argv[0] === 'write' && argv[1]) {
    const manifest = readJson(path.join(repoRoot, 'detox', 'package.json'));
    const metafiles = buildMetafiles();
    const components = currentComponents(repoRoot, metafiles);
    fs.mkdirSync(path.dirname(path.resolve(argv[1])), { recursive: true });
    fs.writeFileSync(path.resolve(argv[1]), `${JSON.stringify(toSbom(components, manifest), null, 2)}\n`);
    const licenses = path.join(path.dirname(argv[1]), path.basename(LICENSES_FILE));
    fs.writeFileSync(path.resolve(licenses), licensesOf(metafiles));
    console.log(`components: ${components.length} packages written to ${argv[1]}, their license texts to ${licenses}`);
  } else if (argv[0] === 'print') {
    console.log(JSON.stringify(currentComponents(), null, 2));
  } else {
    throw new Error('Usage: components.cjs write <file> | print');
  }
}

module.exports = {
  SBOM_FILE,
  LICENSES_FILE,
  TYPE_INLINES,
  licensesOf,
  parseLock,
  componentsOf,
  currentComponents,
  toSbom,
  componentsFromSbom,
  sameComponents,
  compareComponents,
  licenseEntry,
};

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`components: FAIL — ${error.message}`);
    process.exit(1);
  }
}
