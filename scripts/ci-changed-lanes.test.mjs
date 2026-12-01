import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, resolve } from 'node:path';
import test from 'node:test';

import {
  classifyChangedPaths,
  firmwareBundleOnly,
  resolveChangedPaths,
} from './ci-changed-lanes.mjs';

test('the clean-runner card bundle check prints only its boolean', {
  skip: process.platform === 'win32' ? 'The hosted workflows run on Linux' : false,
}, async t => {
  const root = await mkdtemp(resolve(tmpdir(), 'lightweaver-bundle-stdout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['bin', 'scripts', 'lightweaver/scripts', 'lightweaver/public/firmware']) {
    await mkdir(resolve(root, directory), { recursive: true });
  }
  for (const script of ['ci-card-bundle-check.mjs', 'ci-changed-lanes.mjs']) {
    await copyFile(new URL(script, import.meta.url), resolve(root, 'scripts', script));
  }
  await writeFile(resolve(root, 'bin/git'), '#!/bin/sh\nprintf "%s\\n" lightweaver/src/components/LayoutScreen.jsx\n', { mode: 0o755 });
  await writeFile(resolve(root, 'bin/npm'), '#!/bin/sh\nprintf "%s\\n" "npm $1 diagnostic"\n', { mode: 0o755 });
  const signedHash = 'a'.repeat(64);
  await writeFile(resolve(root, 'lightweaver/public/firmware/card-bundle-canonical.json'), JSON.stringify({ bundleSha256: signedHash }));
  await writeFile(resolve(root, 'lightweaver/scripts/build-card-studio.mjs'),
    'console.log(JSON.stringify({ bundleSha256: process.env.TEST_BUNDLE_HASH }));\n');

  for (const [hash, expected] of [[signedHash, 'true\n'], ['b'.repeat(64), 'false\n']]) {
    const result = spawnSync(process.execPath, ['scripts/ci-card-bundle-check.mjs', '--print'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${resolve(root, 'bin')}${delimiter}${process.env.PATH}`,
        CI_BASE_SHA: '1'.repeat(40),
        CI_HEAD_SHA: '2'.repeat(40),
        TEST_BUNDLE_HASH: hash,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    assert.match(result.stderr, /npm ci diagnostic/);
    assert.match(result.stderr, /npm run diagnostic/);
  }
});

const allLanes = {
  source: true,
  browser: true,
  cloud: true,
  production: true,
  firmware: true,
  artifact: true,
};

// A signed card release is on demand, not a tax on every visual change: the
// firmware lane still runs its TESTS for Studio changes (a bundle that no
// longer fits must fail in the exact main gate), but the signer and the site
// deploy read firmwareBundleOnly so a colour tweak neither mints a release nor
// waits twenty minutes for one.
test('Studio-only changes are firmware-sensitive for tests but produce no signed release', () => {
  assert.equal(firmwareBundleOnly(['lightweaver/src/v3/lw-pattern.jsx']), true);
  assert.equal(firmwareBundleOnly(['lightweaver/src/lib/cardProjectResolver.js']), true);
  assert.equal(classifyChangedPaths(['lightweaver/src/v3/lw-pattern.jsx']).firmware, true);
});

test('browser installer helpers retain validation without requiring a signed release', () => {
  for (const path of [
    'packages/installer-core/src/flash-connection.js',
    'packages/installer-core/src/flash-workflow.js',
    'packages/installer-core/test/installer-core.test.js',
  ]) {
    assert.deepEqual(classifyChangedPaths([path]), {
      source: true,
      browser: true,
      cloud: false,
      production: true,
      firmware: true,
      artifact: false,
    }, path);
    assert.equal(firmwareBundleOnly([path]), true, path);
    assert.equal(firmwareBundleOnly([path, 'lightweaver/src/v3/lw-pattern.jsx']), true, path);
    assert.equal(firmwareBundleOnly([path, '.github/workflows/test.yml']), true, path);
  }
});

test('browser installer helpers cannot mask a real signing input', () => {
  const browserHelper = 'packages/installer-core/src/flash-workflow.js';
  for (const hardPath of [
    'firmware/lightweaver-controller/src/main.cpp',
    'firmware/lightweaver-controller/VERSION',
    'firmware/lightweaver-controller/platformio.ini',
    'packages/installer-core/src/constants.js',
    'packages/installer-core/src/firmware-release.js',
    'packages/installer-core/src/new-release-helper.js',
    'packages/installer-core/package.json',
    'scripts/sign-release-artifacts.mjs',
    'release/firmware-manifest.schema.json',
    'release/keys/firmware-public.pem',
    '.github/workflows/build-firmware.yml',
  ]) {
    assert.equal(firmwareBundleOnly([browserHelper, hardPath]), false, hardPath);
  }
  assert.equal(firmwareBundleOnly([browserHelper], { conservative: true }), false);
});

test('classifier repair diff validates firmware without requiring a signed release', () => {
  const paths = [
    'docs/CAPABILITIES.md',
    'lightweaver/tests/three-gpio-playlist-workflow.spec.ts',
    'scripts/ci-changed-lanes.mjs',
    'scripts/ci-changed-lanes.test.mjs',
  ];
  assert.equal(classifyChangedPaths(paths).firmware, true);
  assert.equal(firmwareBundleOnly(paths), true);
  assert.equal(firmwareBundleOnly(['scripts/ci-changed-lanes.mjs']), true);
  assert.equal(firmwareBundleOnly(['.github/workflows/merge-danger.yml']), true);
  assert.equal(firmwareBundleOnly(paths, { conservative: true }), false);
  assert.equal(firmwareBundleOnly([...paths, 'firmware/lightweaver-controller/VERSION']), false);
});

test('real firmware changes still produce a signed release automatically', () => {
  assert.equal(firmwareBundleOnly(['firmware/lightweaver-controller/src/main.cpp']), false);
  assert.equal(firmwareBundleOnly(['firmware/lightweaver-controller/platformio.ini']), false);
  assert.equal(firmwareBundleOnly(['scripts/sign-release-artifacts.mjs']), false);
});

test('a VERSION bump is the on-demand card release trigger', () => {
  assert.equal(firmwareBundleOnly(['firmware/lightweaver-controller/VERSION']), false);
  // Bundled with Studio work: still a real release, so the whole merge signs.
  assert.equal(firmwareBundleOnly([
    'firmware/lightweaver-controller/VERSION',
    'lightweaver/src/v3/lw-pattern.jsx',
  ]), false);
});

test('changes that never touch firmware are not bundle-only either', () => {
  assert.equal(firmwareBundleOnly(['README.md']), false);
  assert.equal(firmwareBundleOnly(['lightweaver/functions/api/library/session.js']), false);
  assert.equal(firmwareBundleOnly([]), false);
});

test('the conservative everything-runs answer never skips a release', () => {
  assert.equal(firmwareBundleOnly(['lightweaver/src/v3/lw-pattern.jsx'], { conservative: true }), false);
});

test('shared Studio UI changes select source, browser, cloud, and firmware-sensitive lanes', () => {
  assert.deepEqual(classifyChangedPaths(['lightweaver/src/v3/lw-pattern.jsx']), {
    source: true,
    browser: true,
    cloud: true,
    production: false,
    firmware: true,
    artifact: false,
  });
});

test('Studio domain libraries select source, browser, cloud, and firmware-sensitive lanes', () => {
  assert.deepEqual(classifyChangedPaths(['lightweaver/src/lib/cardProjectResolver.js']), {
    source: true,
    browser: true,
    cloud: true,
    production: false,
    firmware: true,
    artifact: false,
  });
});

test('every shared-source card target and card bundle input is firmware-sensitive', () => {
  for (const path of [
    'lightweaver/src/v3/lw-pattern.jsx',
    'lightweaver/src/components/card/CardConnectionCenter.jsx',
    'lightweaver/src/card-main.jsx',
    'lightweaver/card.html',
    'lightweaver/scripts/build-card-studio.mjs',
    'firmware/lightweaver-controller/src/LightweaverCardStudio.cpp',
  ]) {
    assert.equal(classifyChangedPaths([path]).firmware, true, `${path} must rebuild the combined firmware`);
  }
});

test('firmware source selects firmware and production contracts without browser suites', () => {
  assert.deepEqual(classifyChangedPaths(['firmware/lightweaver-controller/src/LightweaverWeb.cpp']), {
    source: false,
    browser: false,
    cloud: false,
    production: true,
    firmware: true,
    artifact: false,
  });
});

test('canonical firmware VERSION changes select firmware and production contracts', () => {
  assert.deepEqual(classifyChangedPaths(['firmware/lightweaver-controller/VERSION']), {
    source: false,
    browser: false,
    cloud: false,
    production: true,
    firmware: true,
    artifact: false,
  });
});

test('preserving update release tooling and schemas are firmware-sensitive', () => {
  for (const path of [
    'scripts/build-firmware-update-ticket.mjs',
    'scripts/firmware-update-release.test.mjs',
    'release/firmware-update-ticket.schema.json',
  ]) {
    const lanes = classifyChangedPaths([path]);
    assert.equal(lanes.firmware, true, `${path} must enter protected firmware signing`);
    assert.equal(lanes.production, true, `${path} must run production contracts`);
  }
});

test('preserving update and boot firmware contracts select the bounded firmware lane', () => {
  for (const path of [
    'firmware/lightweaver-controller/tests/firmware-update-ticket.mjs',
    'firmware/lightweaver-controller/tests/firmware-update-state.mjs',
    'firmware/lightweaver-controller/tests/firmware-update-web-contract.mjs',
    'firmware/lightweaver-controller/tests/firmware-boot-health.mjs',
  ]) {
    assert.deepEqual(classifyChangedPaths([path]), {
      source: false,
      browser: false,
      cloud: false,
      production: true,
      firmware: true,
      artifact: false,
    });
  }
});

test('signed generated releases select only the artifact lane', () => {
  assert.deepEqual(classifyChangedPaths([
    'lightweaver/public/firmware/release-manifest.json',
    'lightweaver/public/production/jobs/index.json',
  ]), {
    source: false,
    browser: false,
    cloud: false,
    production: false,
    firmware: false,
    artifact: true,
  });
});

test('bot release commit treats regenerated canonical job source as artifact-only', () => {
  const paths = [
    'lightweaver/public/firmware/release-manifest.json',
    'lightweaver/public/production/jobs/index.json',
    'release/job-sources/bench-fixture-44.json',
  ];
  assert.equal(classifyChangedPaths(paths).firmware, true, 'human job-source edits must still sign');
  assert.deepEqual(classifyChangedPaths(paths, { generatedRelease: true }), {
    source: false,
    browser: false,
    cloud: false,
    production: false,
    firmware: false,
    artifact: true,
  });
});

test('cloud and production paths select their bounded browser lanes', () => {
  assert.deepEqual(classifyChangedPaths(['lightweaver/functions/api/library/session.js']), {
    source: true,
    browser: false,
    cloud: true,
    production: false,
    firmware: false,
    artifact: false,
  });
  assert.deepEqual(classifyChangedPaths(['lightweaver/tests/production-setup.spec.ts']), {
    source: true,
    browser: false,
    cloud: false,
    production: true,
    firmware: false,
    artifact: false,
  });
});

test('workflow and classifier configuration changes conservatively select every lane', () => {
  assert.deepEqual(classifyChangedPaths(['.github/workflows/test.yml']), allLanes);
  assert.deepEqual(classifyChangedPaths(['scripts/ci-changed-lanes.mjs']), allLanes);
});

test('CI controls do not turn a proven package scripts change into a signed release', () => {
  const paths = [
    '.github/workflows/test.yml',
    'scripts/ci-changed-lanes.mjs',
    'scripts/ci-changed-lanes.test.mjs',
    'docs/deployment-checklist.md',
    'lightweaver/package.json',
  ];
  assert.equal(classifyChangedPaths(paths, { cardBundleUnchanged: true }).firmware, true);
  assert.equal(firmwareBundleOnly(paths), true);
});

test('CI controls cannot hide a hard firmware input from signing', () => {
  const paths = [
    '.github/workflows/test.yml',
    'scripts/ci-changed-lanes.mjs',
    'lightweaver/package.json',
    'firmware/lightweaver-controller/src/main.cpp',
  ];
  assert.equal(firmwareBundleOnly(paths), false);
});

test('lightweaver/package.json defers the firmware lane to the byte-level bundle proof, unlike workflow/classifier files', () => {
  // Unproven (default): stays conservative, same as today.
  assert.equal(classifyChangedPaths(['lightweaver/package.json']).firmware, true);
  assert.equal(classifyChangedPaths(['lightweaver/package-lock.json']).firmware, true);

  // Proven unchanged (e.g. a scripts-only alias — build-card-studio.mjs never
  // reads package.json "scripts", so it cannot affect the built bundle):
  // firmware drops, everything else still runs.
  assert.deepEqual(classifyChangedPaths(['lightweaver/package.json'], { cardBundleUnchanged: true }), {
    source: true,
    browser: true,
    cloud: true,
    production: true,
    firmware: false,
    artifact: false,
  });

  // A dependency/version bump that DID change the built bundle fails the
  // byte-level proof, so firmware stays selected — fail closed.
  assert.equal(classifyChangedPaths(['lightweaver/package.json'], { cardBundleUnchanged: false }).firmware, true);

  // Unlike lightweaver/package.json, workflow files and the classifier's own
  // source NEVER defer to the byte check — they stay maximally conservative
  // even when the bundle is proven unchanged.
  assert.equal(classifyChangedPaths(['.github/workflows/test.yml'], { cardBundleUnchanged: true }).firmware, true);
  assert.equal(classifyChangedPaths(['scripts/ci-changed-lanes.mjs'], { cardBundleUnchanged: true }).firmware, true);
});

test('an unavailable push base selects every lane instead of silently skipping checks', () => {
  assert.deepEqual(resolveChangedPaths({
    explicitPaths: [],
    before: '0'.repeat(40),
    head: 'a'.repeat(40),
  }), { paths: [], conservative: true });
});

test('deleting a tracked firmware input still selects the firmware lane', async () => {
  const repository = await mkdtemp(resolve(tmpdir(), 'lightweaver-ci-delete-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repository });
    execFileSync('git', ['config', 'user.name', 'Lightweaver CI'], { cwd: repository });
    execFileSync('git', ['config', 'user.email', 'ci@example.invalid'], { cwd: repository });
    const source = resolve(repository, 'firmware/lightweaver-controller/src/Deleted.cpp');
    await mkdir(resolve(repository, 'firmware/lightweaver-controller/src'), { recursive: true });
    await writeFile(source, '// tracked\n');
    execFileSync('git', ['add', '.'], { cwd: repository });
    execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: repository });
    const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
    await rm(source);
    execFileSync('git', ['add', '-u'], { cwd: repository });
    execFileSync('git', ['commit', '-qm', 'delete fixture'], { cwd: repository });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
    const resolved = resolveChangedPaths({ before, head, cwd: repository });
    assert.deepEqual(resolved, {
      paths: ['firmware/lightweaver-controller/src/Deleted.cpp'],
      conservative: false,
    });
    assert.equal(classifyChangedPaths(resolved.paths).firmware, true);
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
});

test('unknown release-surface paths conservatively run source validation', () => {
  assert.deepEqual(classifyChangedPaths(['docs/deployment-checklist.md']), {
    source: true,
    browser: false,
    cloud: false,
    production: false,
    firmware: false,
    artifact: false,
  });
});

test('a proven-unchanged card bundle drops the firmware lane for Studio paths only', () => {
  const studioPaths = [
    ['lightweaver/src/v3/lw-setup.jsx'],
    ['lightweaver/src/lib/cardLifecycle.js'],
    ['lightweaver/scripts/build-card-studio.mjs'],
    ['lightweaver/vite.config.js'],
    ['lightweaver/card.html'],
  ];
  for (const paths of studioPaths) {
    assert.equal(classifyChangedPaths(paths).firmware, true, `${paths[0]} stays firmware-sensitive without the fact`);
    assert.equal(classifyChangedPaths(paths, { cardBundleUnchanged: true }).firmware, false, `${paths[0]} drops firmware with the fact`);
    assert.equal(classifyChangedPaths(paths, { cardBundleUnchanged: true }).source, true, `${paths[0]} still runs source`);
  }
  // Hard firmware paths are never dropped by the bundle fact.
  for (const paths of [
    ['firmware/lightweaver-controller/src/main.cpp'],
    ['firmware/lightweaver-controller/VERSION'],
    ['packages/installer-core/src/constants.js'],
    ['scripts/sign-release-artifacts.mjs'],
  ]) {
    assert.equal(classifyChangedPaths(paths, { cardBundleUnchanged: true }).firmware, true, `${paths[0]} ignores the bundle fact`);
  }
  // Mixed diffs keep the firmware lane through the hard path.
  assert.equal(classifyChangedPaths(
    ['lightweaver/src/v3/lw-setup.jsx', 'firmware/lightweaver-controller/src/main.cpp'],
    { cardBundleUnchanged: true },
  ).firmware, true);
  // The conservative everything-runs answer is never weakened.
  assert.equal(classifyChangedPaths([], { conservative: true, cardBundleUnchanged: true }).firmware, true);
});

// Deployment orchestration is tested conservatively but does not change the
// firmware binary or authorize a fresh signed card release by itself.
test('site publishing control changes retain all validation without minting firmware', () => {
  const paths = ['.github/workflows/deploy-site.yml', 'scripts/release-receipt.mjs'];
  assert.deepEqual(classifyChangedPaths(paths), allLanes);
  assert.equal(firmwareBundleOnly(paths), true);
  assert.equal(firmwareBundleOnly([...paths, 'firmware/lightweaver-controller/VERSION']), false);
  assert.equal(firmwareBundleOnly([...paths, '.github/workflows/build-firmware.yml']), false);
});

test('before-merge workflow changes retain all checks without requiring firmware signing', () => {
  const workflow = '.github/workflows/branch-tests.yml';
  assert.deepEqual(classifyChangedPaths([workflow]), allLanes);
  assert.equal(firmwareBundleOnly([workflow]), true);
  assert.equal(firmwareBundleOnly([workflow, '.github/workflows/test.yml']), true);
  assert.equal(firmwareBundleOnly([workflow, 'firmware/lightweaver-controller/VERSION']), false);
});

test('exhaustive workflow changes retain all checks without requiring firmware signing', () => {
  const workflow = '.github/workflows/exhaustive.yml';
  const paths = [workflow, 'lightweaver/tests/layout-selected-strip-editor.spec.ts'];
  assert.deepEqual(classifyChangedPaths(paths), allLanes);
  assert.deepEqual(classifyChangedPaths(paths, { cardBundleUnchanged: true }), allLanes);
  assert.equal(firmwareBundleOnly([workflow]), true);
  assert.equal(firmwareBundleOnly(paths), true);
  assert.equal(firmwareBundleOnly(paths, { conservative: true }), false);

  for (const path of [
    '.github/workflows/build-firmware.yml',
    '.github/workflows/new-release-workflow.yml',
    'firmware/lightweaver-controller/VERSION',
    'firmware/lightweaver-controller/src/main.cpp',
    'scripts/sign-release-artifacts.mjs',
  ]) {
    assert.equal(firmwareBundleOnly([...paths, path]), false, path);
  }
});

test('standalone client selects source and browser without card or cloud work', () => {
  for (const path of ['lightweaver/src/client/ClientApp.jsx', 'lightweaver/client.html', 'lightweaver/vite.client.config.js', 'lightweaver/client-public/_headers', 'lightweaver/scripts/client-release.mjs']) {
    const lanes = classifyChangedPaths([path]);
    assert.equal(lanes.source, true);
    assert.equal(lanes.browser, true);
    assert.equal(lanes.firmware, false);
    assert.equal(lanes.cloud, false);
  }
});
