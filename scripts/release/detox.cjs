// Repository policy is separate from the release state machine. Other repositories
// must supply their own package/version/build policy before reusing the runner.
module.exports = {
  repository: 'JenSoftNet/Detox',
  branch: 'master',
  workflow: '.github/workflows/release.yml',
  // Published in this order. All packages share one version; the root package.json
  // only mirrors it and is never published.
  packages: [
    {
      name: '@jensoft-net/detox',
      directory: 'detox',
      // Detox 21: iOS simulators only, so no Android artifacts are required.
      requiredFiles: () => [
        'package.json',
        'README.md',
        'LICENSE',
        'index.js',
        'index.d.ts',
        'client.js',
        'server.js',
        'local-cli/cli.js',
        'dist/index.js',
        'dist/client.js',
        'dist/server.js',
        'dist/cli/detox.js',
        'scripts/postinstall.js',
        'Detox-ios-src.tbz',
        'Detox-ios-framework.tbz',
        'Detox-ios-xcuitest.tbz',
      ],
    },
  ],
  versionFiles: ['package.json', 'detox/package.json'],
  // Only one docs snapshot per major (e.g. 20.x), refreshed by every stable release.
  documentationVersion: (version, npmTag) =>
    npmTag === 'latest' ? `${version.split('.')[0]}.x` : '',
  prereleaseTags: ['next', 'rc', 'alpha'],
  // Native CI for the fork is not chosen yet. These placeholders match no real status,
  // so a publishing release fails closed until they name a real Buildkite pipeline.
  nativeStatus: 'JENSOFT_NATIVE_CI_STATUS',
  nativePipeline: 'https://buildkite.com/JENSOFT_NATIVE_CI_PIPELINE',
  label: 'release',
};
