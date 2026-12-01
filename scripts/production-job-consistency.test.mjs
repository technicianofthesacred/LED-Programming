import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

const repoRoot = resolve(import.meta.dirname, '..');

async function readJson(relativePath) {
  return JSON.parse(await readFile(resolve(repoRoot, relativePath), 'utf8'));
}

function fixtureFacts(job) {
  const controller = job.project.restoreSnapshot.devices.standaloneController;
  const wiringOutput = job.project.restoreSnapshot.layout.wiring.outputs[0];
  const runtimeOutput = job.configuration.config.led.outputs[0];
  const expectedOutput = job.expectedOutputs[0];
  return {
    controllerPin: controller.outputs[0].pin,
    wiringPin: wiringOutput.pin,
    runtimePin: runtimeOutput.pin,
    expectedPin: expectedOutput.pin,
    controllerPixels: controller.outputs[0].pixels,
    runtimePixels: job.configuration.config.led.pixels,
    outputPixels: runtimeOutput.pixels,
    expectedPixels: expectedOutput.pixels,
    colorOrder: job.configuration.config.led.colorOrder,
    expectedColorOrder: expectedOutput.colorOrder,
    brightnessLimit: job.configuration.config.led.brightnessLimit,
    maxMilliamps: job.configuration.config.led.maxMilliamps,
    startupPatternId: job.configuration.config.startupPatternId,
    patternIds: job.configuration.config.patterns.map(pattern => pattern.id),
    lookIds: job.configuration.config.looks.map(look => look.id),
    cycleIds: job.configuration.config.controls.encoder.patternCycleIds,
  };
}

const expectedFixture = {
  controllerPin: 18,
  wiringPin: 18,
  runtimePin: 18,
  expectedPin: 18,
  controllerPixels: 44,
  runtimePixels: 44,
  outputPixels: 44,
  expectedPixels: 44,
  colorOrder: 'GRB',
  expectedColorOrder: 'GRB',
  brightnessLimit: 0.35,
  maxMilliamps: 1500,
  startupPatternId: 'aurora',
  patternIds: ['aurora', 'fire', 'ocean', 'plasma', 'sparkle'],
  lookIds: ['aurora', 'fire', 'ocean', 'plasma', 'sparkle'],
  cycleIds: ['aurora', 'fire', 'ocean', 'plasma', 'sparkle'],
};

test('canonical bench source cannot drift from the physical GPIO 18 fixture', async () => {
  const source = await readJson('release/job-sources/bench-fixture-44.json');
  assert.equal(source.jobId, 'bench-fixture-44');
  assert.deepEqual(fixtureFacts(source), expectedFixture);
});

test('canonical bench generator names GPIO 18 as its only data-pin source', async () => {
  const generator = await readFile(resolve(repoRoot, 'release/job-generators/bench-fixture-44.mjs'), 'utf8');
  assert.match(generator, /const DATA_PIN = 18;/);
  assert.match(generator, /const MAX_MILLIAMPS = 1500;/);
  assert.doesNotMatch(generator, /pin:\s*16\b/);
  assert.equal((generator.match(/pin:\s*DATA_PIN/g) || []).length, 3);
});

test('production schema accepts only optional supported runtime LED protocols', async () => {
  const schema = await readJson('release/production-job.schema.json');
  const runtimeLed = schema.properties.configuration.properties.config.properties.led;
  assert.deepEqual(runtimeLed.properties.type.enum, ['WS2812B', 'WS2815']);
  assert.equal(runtimeLed.required.includes('type'), false, 'legacy production jobs may omit the LED protocol');
});

test('production schema makes source and runtime Kaleidoscope mappings optional and strict', async () => {
  const schema = await readJson('release/production-job.schema.json');
  const strip = schema.$defs.strip;
  const runtimeConfig = schema.properties.configuration.properties.config;
  assert.equal(strip.required.includes('kaleidoscope'), false);
  assert.equal(runtimeConfig.required.includes('kaleidoscopeMappings'), false);
  assert.equal(strip.properties.kaleidoscope.$ref, '#/$defs/kaleidoscope');
  assert.equal(runtimeConfig.properties.kaleidoscopeMappings.items.$ref, '#/$defs/runtimeKaleidoscopeMapping');
  assert.equal(schema.$defs.kaleidoscope.additionalProperties, false);
  assert.equal(schema.$defs.runtimeKaleidoscopeMapping.additionalProperties, false);

  const index = await readJson('lightweaver/public/production/jobs/index.json');
  const entry = index.jobs.find(job => job.jobId === 'bench-fixture-44');
  const artifact = await readJson(`lightweaver/public${entry.url}`);
  assert.equal(Object.hasOwn(artifact.project.restoreSnapshot.layout.strips[0], 'kaleidoscope'), false);
  assert.equal(Object.hasOwn(artifact.configuration.config, 'kaleidoscopeMappings'), false);
});

test('published bench artifact and index match the canonical source', async () => {
  const index = await readJson('lightweaver/public/production/jobs/index.json');
  const entry = index.jobs.find(job => job.jobId === 'bench-fixture-44');
  assert.ok(entry, 'bench-fixture-44 must be present in the public production index');

  const artifact = await readJson(`lightweaver/public${entry.url}`);
  assert.equal(artifact.digest, entry.digest);
  assert.equal(artifact.jobId, 'bench-fixture-44');
  assert.deepEqual(fixtureFacts(artifact), expectedFixture);
});

test('generator and job builder reproduce the committed source, artifact, and index metadata', async () => {
  const temporary = await mkdtemp(resolve(tmpdir(), 'lightweaver-production-job-'));
  try {
    const generatedSourcePath = resolve(temporary, 'bench-fixture-44.json');
    const temporaryPublicRoot = resolve(temporary, 'public');
    execFileSync(process.execPath, [
      resolve(repoRoot, 'release/job-generators/bench-fixture-44.mjs'),
      '--manifest', resolve(repoRoot, 'lightweaver/public/firmware/release-manifest.json'),
      '--output', generatedSourcePath,
    ], { cwd: repoRoot, stdio: 'pipe' });

    const [generatedSource, committedSource] = await Promise.all([
      readFile(generatedSourcePath),
      readFile(resolve(repoRoot, 'release/job-sources/bench-fixture-44.json')),
    ]);
    assert.deepEqual(generatedSource, committedSource, 'committed job source must be exact generator output');

    execFileSync(process.execPath, [
      resolve(repoRoot, 'scripts/build-production-job.mjs'),
      '--input', generatedSourcePath,
      '--public-root', temporaryPublicRoot,
    ], { cwd: repoRoot, stdio: 'pipe' });

    const temporaryIndex = JSON.parse(await readFile(resolve(temporaryPublicRoot, 'production/jobs/index.json'), 'utf8'));
    assert.equal(temporaryIndex.jobs.length, 1);
    const generatedEntry = temporaryIndex.jobs[0];
    assert.equal(generatedEntry.jobId, 'bench-fixture-44');
    assert.equal(generatedEntry.url, `/production/jobs/${generatedEntry.digest}.lwjob.json`);

    const generatedArtifact = await readFile(resolve(temporaryPublicRoot, generatedEntry.url.slice(1)));
    const generatedArtifactJson = JSON.parse(generatedArtifact);
    assert.equal(generatedArtifactJson.digest, generatedEntry.digest);
    assert.equal(generatedEntry.size, generatedArtifact.byteLength);
    assert.equal(generatedEntry.artifactSha256, createHash('sha256').update(generatedArtifact).digest('hex'));

    const committedIndex = await readJson('lightweaver/public/production/jobs/index.json');
    const committedEntry = committedIndex.jobs.find(job => job.jobId === 'bench-fixture-44');
    assert.deepEqual(generatedEntry, committedEntry, 'committed index metadata must be exact builder output');
    const committedArtifact = await readFile(resolve(repoRoot, `lightweaver/public${committedEntry.url}`));
    assert.deepEqual(generatedArtifact, committedArtifact, 'committed artifact must be exact builder output');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('generator advances the required release without raising the trusted firmware floor', async () => {
  const temporary = await mkdtemp(resolve(tmpdir(), 'lightweaver-production-floor-'));
  try {
    const manifestPath = resolve(temporary, 'release-manifest.json');
    const outputPath = resolve(temporary, 'bench-fixture-44.json');
    await writeFile(manifestPath, JSON.stringify({
      target: 'esp32-s3-n16r8',
      firmwareVersion: '1.1.0',
      buildId: 'a'.repeat(40),
    }));
    execFileSync(process.execPath, [
      resolve(repoRoot, 'release/job-generators/bench-fixture-44.mjs'),
      '--manifest', manifestPath,
      '--output', outputPath,
    ], { cwd: repoRoot, stdio: 'pipe' });

    const generated = JSON.parse(await readFile(outputPath, 'utf8'));
    assert.equal(generated.firmware.version, '1.1.0');
    assert.equal(generated.firmware.minimumVersion, '1.0.0');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('Branch tests proves pull requests on hosted runners and can never deploy', async () => {
  const read = async name => (await readFile(resolve(repoRoot, '.github/workflows', name), 'utf8')).replace(/\r\n/g, '\n');
  const branch = await read('branch-tests.yml');
  const merged = await read('test.yml');
  // Deploy and signer start from a completed "Tests" run. A pull-request run
  // must never be able to satisfy that trigger.
  assert.match(branch, /^name: Branch tests$/m);
  for (const downstream of ['deploy-site.yml', 'build-firmware.yml']) {
    assert.doesNotMatch(await read(downstream), /Branch tests/, downstream);
  }
  assert.match(branch, /^on:\n  pull_request:/m);
  assert.doesNotMatch(branch, /^    paths(?:-ignore)?:/m, 'required PR checks must also report on docs-only changes');
  assert.doesNotMatch(branch, /^  (push|merge_group|workflow_run|workflow_dispatch|pull_request_target):/m);
  assert.match(branch, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(branch, /secrets\./, 'pull requests from forks must not reach repository secrets');
  // This repository is public: a self-hosted runner would let any outside
  // pull request run code on a private machine.
  assert.doesNotMatch(branch, /self-hosted/);
  for (const line of branch.match(/^    runs-on: .*$/gm)) assert.equal(line, '    runs-on: ubuntu-24.04');
  assert.match(branch, /cancel-in-progress: true/);
  // Each lane is a copy of the merged-source gate's lane; fail when one drifts.
  const jobBlock = (text, name) => {
    const start = text.indexOf(`\n  ${name}:\n`);
    assert.notEqual(start, -1, name);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n  [a-z_-]+:\n/);
    return (next === -1 ? rest : rest.slice(0, next + 1)).trimEnd();
  };
  for (const name of ['source', 'browser', 'browser_journeys', 'browser_windowless', 'browser_firmware_update', 'cloud', 'production']) {
    assert.equal(jobBlock(branch, name), jobBlock(merged, name), `${name} drifted from test.yml`);
  }
  for (const name of ['firmware', 'artifact']) {
    assert.doesNotMatch(branch, new RegExp(`^  ${name}:$`, 'm'), `${name} stays after merge`);
  }
});

test('fast Tests workflow relies on selected lane conclusions without a runner-only aggregate', async () => {
  const workflow = (await readFile(resolve(repoRoot, '.github/workflows/test.yml'), 'utf8')).replace(/\r\n/g, '\n');
  assert.doesNotMatch(workflow, /^\s{2}pull_request:/m, 'Tests must not spend minutes on every PR update');
  assert.doesNotMatch(workflow, /github\.event\.pull_request/, 'removed PR events must not remain in source selection');
  assert.match(workflow, /merge_group:/);
  assert.match(workflow, /^\s{2}workflow_dispatch:/m);
  assert.match(workflow, /branches:\s*\n\s*- main/);
  assert.doesNotMatch(workflow, /workflow_call:/);
  const jobs = ['classify', 'source', 'browser', 'cloud', 'production', 'firmware', 'artifact'];
  for (const [index, job] of jobs.entries()) {
    assert.match(workflow, new RegExp(`^  ${job}:`, 'm'), `Tests workflow must define ${job}`);
    const start = workflow.indexOf(`\n  ${job}:\n`);
    const nextJob = jobs[index + 1];
    const end = nextJob ? workflow.indexOf(`\n  ${nextJob}:\n`, start + 1) : workflow.length;
    const segment = workflow.slice(start, end);
    const timeout = segment.match(/^\s{4}timeout-minutes:\s*(\d+)\s*$/m);
    assert.ok(timeout, `${job} must have a bounded timeout`);
    // Browser smoke alone may run to 45 min (raised 2026-11-22 after the set
    // outgrew 30 on GitHub runners); every other lane stays at 30.
    const cap = job === 'browser' ? 45 : 30;
    assert.ok(Number(timeout[1]) <= cap, `${job} timeout must not exceed ${cap} minutes`);
  }
  assert.doesNotMatch(workflow, /^  gate:/m, 'workflow conclusion must not require a separate billed runner');
  // The merge queue's required check runs only for merge groups, and a push
  // to main reuses a passed merge-group run for the same commit.
  const prChecks = workflow.slice(workflow.indexOf('\n  pr-checks:\n'));
  assert.match(prChecks, /if: always\(\) && github\.event_name == 'merge_group'/);
  for (const job of ['source', 'browser', 'browser_journeys', 'browser_windowless', 'browser_firmware_update', 'cloud', 'production', 'firmware', 'artifact']) {
    assert.match(prChecks, new RegExp(`^          \\S+ ${job}$`, 'm'), `pr-checks must require ${job}`);
  }
  assert.match(workflow, /id: reuse\n\s+if: github\.event_name == 'push'[\s\S]*?event=merge_group&status=success/);
  assert.match(workflow, /id: lanes\n\s+if: steps\.reuse\.outputs\.reused != 'true'/);
  // Without a merge queue, a push reuses the PR's Branch tests proof only for
  // the lanes Branch tests runs, and only for the exact tested tree.
  for (const lane of ['source', 'browser', 'cloud', 'production']) {
    assert.match(workflow, new RegExp(`^      ${lane}: \\$\\{\\{ steps\\.reuse\\.outputs\\.pr_proved == 'true' && 'false' \\|\\| steps\\.lanes\\.outputs\\.${lane} \\}\\}$`, 'm'));
  }
  for (const lane of ['firmware', 'artifact']) {
    assert.match(workflow, new RegExp(`^      ${lane}: \\$\\{\\{ steps\\.lanes\\.outputs\\.${lane} \\}\\}$`, 'm'), `${lane} is never skipped on a PR proof`);
  }
  assert.match(workflow, /branch-tests-proved-tree-\$tree/);
  assert.match(workflow, /head_repository_id == \.workflow_run\.repository_id/);
  const branch = (await readFile(resolve(repoRoot, '.github/workflows/branch-tests.yml'), 'utf8')).replace(/\r\n/g, '\n');
  const branchChecks = branch.slice(branch.indexOf('\n  pr-checks:\n'));
  assert.ok(branchChecks.indexOf('Require every selected lane') < branchChecks.indexOf('branch-tests-proved-tree-'), 'proof is uploaded only after the lanes are confirmed');
  assert.doesNotMatch(workflow, /npm run launch:(?:source|check)/, 'fast lanes must not rerun the monolithic launch gate');
  assert.doesNotMatch(workflow, /test:release-ui|--shard=/, 'blocking browser validation must remain a focused smoke set');
  for (const [job, nextJob] of [
    ['source', 'browser'],
    ['browser', 'cloud'],
    ['cloud', 'production'],
    ['production', 'firmware'],
  ]) {
    const segment = workflow.slice(workflow.indexOf(`\n  ${job}:\n`), workflow.indexOf(`\n  ${nextJob}:\n`));
    assert.match(segment, /npm ci[\s\S]*?ensure-rollup-native\.mjs/, `${job} must restore Rollup after npm ci`);
  }
  const sourceJob = workflow.slice(workflow.indexOf('\n  source:\n'), workflow.indexOf('\n  browser:\n'));
  assert.match(sourceJob, /playwright install --with-deps chromium/, 'mapper geometry tests require pinned Chromium');
});

test('protected signer consumes the exact successful Tests revision without an artifact loop', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/build-firmware.yml'), 'utf8');
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /workflows: \["Tests"\]/);
  assert.match(workflow, /github\.event\.workflow_run\.head_sha/);
  assert.match(workflow, /npm run ci:firmware-sensitive/);
  assert.match(workflow, /-f revision="\$SIGNED_SHA"/);
  assert.doesNotMatch(
    workflow,
    /^\s+push:/m,
    'generated signer commits must not retrigger the signer through a push event',
  );
});

test('focused package scripts compose existing checks without weakening launch contracts', async () => {
  const packageJson = await readJson('lightweaver/package.json');
  for (const name of [
    'ci:source-build',
    'ci:browser-smoke',
    'ci:browser-smoke-journeys',
    'ci:browser-regression',
    'ci:cloud',
    'ci:production',
    'ci:firmware-sensitive',
    'ci:artifact:contracts',
    'ci:artifact',
    'ci:artifact:release-ui',
  ]) assert.ok(packageJson.scripts[name], `${name} must exist`);
  assert.equal(
    packageJson.scripts['ci:artifact'],
    'npm run ci:artifact:contracts && npm run firmware:check-bin',
  );
  assert.match(packageJson.scripts['launch:source'], /test:release-ui/);
  assert.match(packageJson.scripts['launch:check'], /launch:source/);
  assert.match(packageJson.scripts['launch:check'], /firmware:check-bin/);
  const signer = await readFile(resolve(repoRoot, '.github/workflows/build-firmware.yml'), 'utf8');
  assert.match(signer, /Verify signed release set\s*\n\s*run: npm run ci:artifact:contracts --prefix lightweaver/);
  // The signed manifest must be read back through the install screen in a
  // browser BEFORE it is pushed. A generated signer commit never triggers
  // Tests, so this is the only gate a manifest-shaped break reaches.
  assert.match(signer, /git rebase origin\/main\s*\n\s*npm run ci:artifact --prefix lightweaver\s*\n\s*npm run ci:artifact:release-ui --prefix lightweaver\s*\n\s*signed_sha="\$\(git rev-parse HEAD\)"/);
  assert.match(signer, /environment: firmware-release\s*\n\s*permissions:\s*\n\s*contents: read/);
  assert.match(signer, /Commit the signed release if it changed\s*\n\s*if: steps\.release\.outputs\.changed == 'true'\s*\n\s*env:\s*\n\s*SIGNER_PUSH_KEY:/);
  assert.match(signer, /git push "git@github\.com:\$GITHUB_REPOSITORY\.git" "\$SIGNED_SHA:refs\/heads\/main"/);
  assert.doesNotMatch(signer, /git push origin HEAD:main/);
});

test('deploy workflow explicitly records a credential-skipped publish as not run', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/deploy-site.yml'), 'utf8');
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /revision:/);
  assert.match(workflow, /npm run ci:artifact/);
  assert.match(workflow, /git ls-remote origin refs\/heads\/main/);
  assert.doesNotMatch(workflow, /uses: \.\/\.github\/workflows\/test\.yml/);
  assert.match(workflow, /Production publish: NOT RUN/);
  assert.match(workflow, /is not a deployment and must not be used as shipment evidence/);
  assert.match(workflow, /PROD_CHECK_REQUIRED: '1'/);
});

test('artifact-only Tests completion defers to the signer exact-SHA dispatch', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/deploy-site.yml'), 'utf8');
  assert.match(workflow, /group: deploy-site\s*\n[\s\S]*?cancel-in-progress: \$\{\{ github\.event_name == 'workflow_dispatch' \}\}/);
  assert.match(workflow, /ARTIFACT_ONLY: \$\{\{ steps\.changes\.outputs\.artifact \}\}/);
  assert.match(workflow, /EVENT_NAME" = "workflow_run".*ARTIFACT_ONLY" = "true".*FIRMWARE_SENSITIVE" != "true"/s);
  assert.match(workflow, /Signer artifact commits deploy only through their explicit signed-SHA dispatch/);
  assert.match(workflow, /EVENT_NAME" = "workflow_run".*FIRMWARE_SENSITIVE" = "true"/s);
});

test('manual deploy cannot bypass protected signing for a firmware-sensitive revision', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/deploy-site.yml'), 'utf8');
  assert.match(workflow, /expected_signer_email=.*build-firmware\.yml/);
  assert.match(workflow, /--format=%ce.*expected_signer_email/);
  assert.doesNotMatch(workflow, /4189828?2\+github-actions/, 'deploy must derive signer identity from the signer workflow');
  assert.match(workflow, /SIGNED_RELEASE_COMMIT: \$\{\{ steps\.changes\.outputs\.signed_release \}\}/);
  assert.match(workflow, /FIRMWARE_SENSITIVE" = "true".*SIGNED_RELEASE_COMMIT" != "true"/s);
  assert.match(workflow, /EVENT_NAME" = "workflow_dispatch"/);
  assert.match(workflow, /Manual deploy cannot bypass the protected firmware signer/);
});

test('focused browser script covers core workflow without embedding the full release suite', async () => {
  const packageJson = await readJson('lightweaver/package.json');
  // Since 2026-11-24 the hosted smoke runs as two parallel jobs; together
  // they must still carry the whole core workflow.
  const smoke = `${packageJson.scripts['ci:browser-smoke']} && ${packageJson.scripts['ci:browser-smoke-journeys']}`;
  const regression = packageJson.scripts['ci:browser-regression'];
  // The core workflow the smoke lane must always carry. Pinned as required
  // members rather than one exact string: adding a spec to the lane (as the
  // sections work did on 2026-09-11) must not turn main red in a lane that
  // never ran the added spec. Dropping one of these still fails.
  assert.match(smoke, /(?:^| && )playwright test tests\/fresh-install-usb-wifi\.spec\.ts --project=chromium --workers=1(?: && |$)/);
  assert.match(smoke, /(?:^| && )playwright test tests\/workflow\.spec\.ts tests\/screen-smoke\.spec\.ts tests\/card-workspace\.spec\.ts --project=chromium --workers=1 --grep "/);
  for (const title of [
    'imports SVG',
    'every primary screen',
    'Hardware loads the verified production project',
    'Hardware offers an exact current project',
    'reachable recovering factory card uses URL IP',
    'a section preview targets the real zone once the card actually reports it',
  ]) {
    assert.match(smoke, new RegExp(title), `smoke lane must still select ${title}`);
  }
  assert.match(smoke, /playwright test tests\/card-home-checks\.spec\.ts --project=chromium --workers=1 --grep "W16-https"/);
  for (const spec of [
    'notice-layer', 'strip-discovery', 'journey-continuity', 'journey-edits', 'journey-ownership',
    'journey-j01', 'journey-readback', 'journey-count-save', 'journey-firmware-identity',
  ]) {
    assert.match(smoke, new RegExp(`tests/${spec}\\.spec\\.ts`), `smoke lane must still run ${spec}`);
  }
  assert.match(smoke, /--workers=1'?$/);
  assert.match(regression, /npm run test:show/);
  assert.match(regression, /npm run test:screen-recovery/);
  assert.match(regression, /tests\/pattern-lab-authoring\.spec\.ts/);
  assert.match(regression, /npm run test:mobile/);
  assert.doesNotMatch(smoke, /test:release-ui|--shard/);
  assert.match(packageJson.scripts['launch:source'], /npm run ci:browser-regression/);
  assert.doesNotMatch(packageJson.scripts['launch:source'], /npm run test:(?:show|screen-recovery)/);
});

test('Tests workflow runs only the bounded browser smoke and targeted card checks', async () => {
  const workflow = (await readFile(resolve(repoRoot, '.github/workflows/test.yml'), 'utf8')).replace(/\r\n/g, '\n');
  const browserJobs = [
    // Dealt out over five parallel jobs by scripts/run-chain-part.mjs; the chain itself is unchanged.
    ['browser', 'browser_journeys', 'ci:browser-smoke:part'],
    ['browser_journeys', 'browser_windowless', 'ci:browser-smoke-journeys'],
    ['browser_windowless', 'browser_firmware_update', 'test:windowless:browser'],
    ['browser_firmware_update', 'cloud', 'test:firmware-update:browser'],
  ];
  const browserRegion = workflow.slice(workflow.indexOf('\n  browser:\n'), workflow.indexOf('\n  cloud:\n'));
  for (const [job, nextJob, command] of browserJobs) {
    const start = workflow.indexOf(`\n  ${job}:\n`);
    const end = workflow.indexOf(`\n  ${nextJob}:\n`, start + 1);
    assert.ok(start >= 0 && end > start, `${job} must be an independent browser job`);
    const segment = workflow.slice(start, end);
    assert.match(segment, /^    needs: classify$/m, `${job} must not wait for a sibling browser job`);
    assert.match(segment, /^    if: needs\.classify\.outputs\.browser == 'true'$/m);
    assert.equal((segment.match(new RegExp(`npm run ${command}(?![\\w:-])`, 'g')) || []).length, 1);
    assert.equal((browserRegion.match(new RegExp(`npm run ${command}(?![\\w:-])`, 'g')) || []).length, 1);
    assert.doesNotMatch(segment, /ci:browser-regression/);
  }
});

test('deployment checklist describes the exhaustive launch check as weekly', async () => {
  const checklist = await readFile(resolve(repoRoot, 'docs/deployment-checklist.md'), 'utf8');
  assert.doesNotMatch(checklist, /nightly(?:\/manual)? `Exhaustive launch check`|runs nightly/);
  assert.match(checklist, /weekly\/manual `Exhaustive launch check`/);
});

test('exhaustive workflow retains the complete launch gate and Linux Rollup repair', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/exhaustive.yml'), 'utf8');
  assert.match(workflow, /npm ci --prefix lightweaver[\s\S]*node lightweaver\/scripts\/ensure-rollup-native\.mjs/);
  assert.match(workflow, /npm run launch:check/);
});

test('deploy allows the Cloudflare asset graph to converge before declaring failure', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/deploy-site.yml'), 'utf8');
  const attempts = workflow.match(/for attempt in \$\(seq 1 (\d+)\); do/);
  assert.ok(attempts, 'live verification must use an explicit bounded retry count');
  assert.ok(Number(attempts[1]) >= 12, 'live verification must allow at least two minutes of edge convergence');
  assert.match(workflow, /sleep 10/);
});
