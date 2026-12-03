import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { cardProjectFingerprint } from '../src/lib/cardProjectResolver.js';
import { projectAction } from './harness/projectActions';

const capturedPageErrors = new WeakMap<object, string[]>();

test.afterEach(async ({ page }) => {
  expect(capturedPageErrors.get(page) || [], 'Show emitted an uncaught page error').toEqual([]);
});

async function installShowStubs(page: any, { seedProject = null as any, realJsonDownloads = false } = {}) {
  await page.route(/^https?:\/\/(?:lightweaver\.local|192\.168\.4\.1)(?::\d+)?\//, (route) => route.abort());
  await page.addInitScript(({ seedProject, realJsonDownloads }) => {
    if (!sessionStorage.getItem('show-test-initialized')) {
      localStorage.clear();
      if (seedProject) localStorage.setItem('lw_autosave_v3', JSON.stringify(seedProject));
      sessionStorage.setItem('show-test-initialized', 'true');
    }
    // Show frame streaming is a hardware mutation. The real Studio requires a
    // previously paired card and re-verifies that exact identity before it
    // opens the direct WebSocket, so this fixture must model the same contract
    // instead of relying on a socket stub alone.
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({
      version: 1,
      id: 'lw-show-test',
      name: 'Show test card',
      hostname: '',
      address: '',
      firmwareVersion: '1.0.0',
      buildId: 'show-test',
      acknowledgedAt: '2026-07-14T00:00:00.000Z',
    }));
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (/^http:\/\/lightweaver\.local\/api\/(?:firmware-info|status)$/.test(url)) {
        const project = JSON.parse(localStorage.getItem('lw_show_test_card_project_v1') || '{}');
        return Promise.resolve(new Response(JSON.stringify({
          app: 'Lightweaver',
          provisioningContractVersion: 1,
          cardId: 'lw-show-test',
          cardName: 'Show test card',
          firmwareVersion: '1.0.0',
          buildId: 'show-test',
          bootId: 'show-test-boot',
          runtimePhase: 'ready',
          knownGoodProject: true,
          commandReady: true,
          outputReady: true,
          playbackReady: true,
          capabilities: { physicalFrameOrder: { version: 1 } },
          projectId: project.projectId,
          projectRevision: project.projectRevision,
          projectFingerprint: project.projectFingerprint,
          led: { pixels: 44 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      if (url === 'http://lightweaver.local/api/control' && init?.method === 'POST') {
        (window as any).__showControls.push(JSON.parse(String(init.body)));
        return Promise.resolve(Response.json({ ok: true }));
      }
      return nativeFetch(input, init);
    };
    (window as any).__audioReads = 0;
    (window as any).__frames = [];
    (window as any).__showControls = [];
    (window as any).__micRequests = [];
    (window as any).__stoppedMicTracks = 0;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia() {
          return new Promise((resolve, reject) => {
            (window as any).__micRequests.push({ resolve, reject });
          });
        },
      },
    });
    (window as any).__resolveMic = (index = 0) => {
      const track = { stop() { (window as any).__stoppedMicTracks += 1; } };
      (window as any).__micRequests[index].resolve({ getTracks: () => [track] });
    };
    (window as any).__rejectMic = (message = 'permission denied', index = 0) => {
      (window as any).__micRequests[index].reject(new Error(message));
    };

    class FakeAudioContext {
      sampleRate = 48000;
      state = 'running';
      destination = {};
      createAnalyser() {
        const analyser: any = {
          context: this,
          fftSize: 2048,
          smoothingTimeConstant: 0,
          connect() {},
          disconnect() {},
          get frequencyBinCount() { return this.fftSize / 2; },
          getByteFrequencyData(values: Uint8Array) {
            (window as any).__audioReads += 1;
            const pulse = 64 + ((window as any).__audioReads % 32);
            values.fill(pulse);
          },
        };
        return analyser;
      }
      createMediaElementSource() { return { connect() {}, disconnect() {} }; }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      resume() { this.state = 'running'; return Promise.resolve(); }
      close() { this.state = 'closed'; return Promise.resolve(); }
    }
    (window as any).AudioContext = FakeAudioContext;
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      configurable: true,
      value() { (this as any).__playing = true; return Promise.resolve(); },
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'pause', {
      configurable: true,
      value() { (this as any).__playing = false; },
    });
    (window as any).__showProjectBlob = null;
    (window as any).showSaveFilePicker = undefined;
    const createObjectURL = URL.createObjectURL.bind(URL);
    (URL as any).createObjectURL = (value: Blob) => {
      if (value?.type === 'application/json') {
        (window as any).__showProjectBlob = value;
        return realJsonDownloads ? createObjectURL(value) : 'blob:show-project';
      }
      return 'blob:show-song';
    };
    (URL as any).revokeObjectURL = () => {};

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 0;
      bufferedAmount = 0;
      onopen: null | (() => void) = null;
      onclose: null | (() => void) = null;
      constructor() {
        setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
      }
      send(payload: string) { (window as any).__frames.push(JSON.parse(payload)); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    (window as any).WebSocket = FakeWebSocket;

    // __frames logs WS MESSAGES, and one message is one CHUNK, not one frame:
    // past FRAME_CHUNK_MAX_PIXELS (416) a frame is split into messages
    // carrying a per-segment 'start' write offset, because the card silently
    // drops any payload over 4096 bytes (src/lib/frameChunking.js). The raw
    // log stays as it is — chunk structure is worth being able to inspect —
    // and these helpers give the assertions back the vocabulary they mean,
    // regrouped exactly as the firmware and tests/card-frame-stream.mjs do.
    //
    // A chunk continues the open frame only when it starts precisely where
    // that frame ended. Anything else — including a resend from pixel 0 —
    // opens a NEW frame, so a dropped or misaligned chunk surfaces as an extra
    // frame instead of being quietly stitched over.
    (window as any).__streamedFrames = () => {
      const frames: string[][] = [];
      for (const message of (window as any).__frames) {
        const segment = message.seg[0];
        const start = segment.start ?? 0;
        const open = frames.at(-1);
        if (start > 0 && open && open.length === start) open.push(...segment.i);
        else frames.push([...segment.i]);
      }
      return frames;
    };
    // An active stream re-sends its latest frame every FRAME_KEEPALIVE_MS
    // (850ms) so the card's 2s frame-source watchdog never takes the canvas
    // back mid-show. The frame log therefore keeps growing even while the show
    // is frozen — measured at one resend per ~896ms, one pump tick past the
    // threshold. Collapsing consecutive identical frames leaves the quantity a
    // frozen show must actually hold still: how many DIFFERENT frames reached
    // the card. "Rendered again" stays covered by data-frame-version and
    // "analysed again" by __audioReads, so nothing is given up here.
    (window as any).__distinctFrames = () => (window as any).__streamedFrames()
      .filter((pixels: string[], index: number, all: string[][]) => index === 0
        || pixels.join() !== all[index - 1].join());
  }, { seedProject, realJsonDownloads });
}

async function installMatchingShowCardProject(page: any, project: any) {
  const evidence = {
    projectId: project.id,
    projectRevision: Number.isSafeInteger(project.revision) ? project.revision : 0,
    projectFingerprint: cardProjectFingerprint(project),
  };
  expect(evidence.projectId).toBeTruthy();
  expect(evidence.projectFingerprint).toMatch(/^[a-f0-9]{16,64}$/);
  await page.evaluate((nextEvidence) => {
    localStorage.setItem('lw_show_test_card_project_v1', JSON.stringify(nextEvidence));
  }, evidence);
}

async function readCanonicalShowProject(page: any) {
  await projectAction(page, 'Export project');
  await expect.poll(async () => page.evaluate(() => Boolean((window as any).__showProjectBlob))).toBe(true);
  const project = await page.evaluate(async () => JSON.parse(await (window as any).__showProjectBlob.text()));
  // Close the Projects panel the export opened, so it cannot cover the Show controls.
  const close = page.getByRole('button', { name: 'Close Projects' });
  if (await close.isVisible()) await close.click();
  return project;
}

async function connectMatchingShowCard(page: any) {
  // Do not sample the already-present localStorage value until Show has
  // rendered the restored project. On a slower Linux runner the old fixture
  // could observe the pre-hydration value twice, authorize that fingerprint,
  // and then have ProjectContext's canonical 500ms autosave invalidate the
  // authority before the first frame reached the socket.
  const stage = page.getByTestId('show-stage');
  await expect(stage).toBeVisible({ timeout: 10_000 });
  await expect(stage).toHaveAttribute('data-frame-version', /\d+/, { timeout: 10_000 });

  // Export uses the exact serializeProject() snapshot passed into Show. That
  // is the deterministic identity boundary; localStorage can legitimately lag
  // it while ProjectContext's debounced canonical autosave is still pending.
  const activeProject = await readCanonicalShowProject(page);
  const project = {
    projectId: activeProject.id,
    projectRevision: Number.isSafeInteger(activeProject.revision) ? activeProject.revision : 0,
    projectFingerprint: cardProjectFingerprint(activeProject),
  };
  expect(project.projectId).toBeTruthy();
  expect(project.projectFingerprint).toMatch(/^[a-f0-9]{16,64}$/);
  await page.evaluate(async (project) => {
    localStorage.setItem('lw_show_test_card_project_v1', JSON.stringify(project));
    const readiness = {
      app: 'Lightweaver',
      provisioningContractVersion: 1,
      cardId: 'lw-show-test',
      firmwareVersion: '1.0.0',
      buildId: 'show-test',
      bootId: 'show-test-boot',
      runtimePhase: 'ready',
      knownGoodProject: true,
      commandReady: true,
      outputReady: true,
      playbackReady: true,
      capabilities: { physicalFrameOrder: { version: 1 } },
      projectId: project.projectId,
      projectRevision: project.projectRevision,
      projectFingerprint: project.projectFingerprint,
    };
    const event = {
      type: 'card-verified',
      via: 'direct',
      host: 'lightweaver.local',
      card: {
        id: readiness.cardId,
        firmwareVersion: readiness.firmwareVersion,
        buildId: readiness.buildId,
      },
      readiness,
    };
    const { getSharedCardLink } = await import('/src/lib/cardLink.js');
    const link = getSharedCardLink();
    link.dispatch(event);
    link.dispatch(event);
  }, project);
}

async function openShow(page: any, options = {}) {
  const pageErrors: string[] = [];
  capturedPageErrors.set(page, pageErrors);
  page.on('pageerror', (error: Error) => pageErrors.push(error.stack || error.message));
  await installShowStubs(page, options);
  await page.goto('/#screen=show', { waitUntil: 'domcontentloaded' });
  const stage = page.getByTestId('show-stage');
  await expect(stage).toBeVisible({ timeout: 10_000 });
  await expect(stage).toHaveAttribute('data-frame-version', /\d+/, { timeout: 10_000 });
  await expect.poll(async () => page.evaluate(() => localStorage.getItem('lw_autosave_v3'))).not.toBeNull();
  const project = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  await installMatchingShowCardProject(page, project);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await connectMatchingShowCard(page);
  await expect(stage).toBeVisible({ timeout: 10_000 });
  await expect(stage).toHaveAttribute('data-frame-version', /\d+/, { timeout: 10_000 });
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Connected/, { timeout: 10_000 });
  expect(pageErrors, `Show page errors:\n${pageErrors.join('\n')}`).toEqual([]);
}

async function mutateSavedLayout(page: any, mutate: (layout: any) => void) {
  await expect.poll(async () => page.evaluate(() => localStorage.getItem('lw_autosave_v3'))).not.toBeNull();
  const project = await page.evaluate((source) => {
    const project = JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}');
    // eslint-disable-next-line no-eval
    const apply = (0, eval)(`(${source})`);
    apply(project.layout);
    // These Show fixtures author their physical order through patchBoard.
    // Discard the default project's now-stale compiled wiring after resizing
    // strips so the active project remains installable and fingerprintable.
    project.layout.wiring = null;
    localStorage.setItem('lw_autosave_v3', JSON.stringify(project));
    return project;
  }, mutate.toString());
  await installMatchingShowCardProject(page, project);
  // Write it again on the way IN, before the app boots.
  //
  // The write above happens while the app is live, holding the unmutated
  // project in memory — and its autosave can land between that write and this
  // reload, putting the old project straight back. The reload then reads what
  // the app saved, not what the test asked for, and the screen renders the
  // pre-mutation layout: 44 pixels instead of 6, or the connected template
  // where the Mandala fallback was expected. Fast machines win that race and
  // slow CI runners lose it, which is exactly the shape of a test that fails
  // only in CI.
  //
  // An init script runs before any application code on the next load, so
  // nothing can overwrite it first.
  await page.addInitScript((saved) => {
    localStorage.setItem('lw_autosave_v3', saved);
  }, JSON.stringify(project));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await connectMatchingShowCard(page);
  await expect(page.getByTestId('show-stage')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-frame-version', /\d+/, { timeout: 10_000 });
  await expect(page.getByTestId('card-link-status')).toHaveAccessibleName(/Connected/, { timeout: 10_000 });
}

async function loadSong(page: any, name = 'fixture.wav') {
  await page.getByTestId('show-song-input').setInputFiles({
    name,
    mimeType: 'audio/wav',
    buffer: Buffer.from('RIFFfixture'),
  });
  await expect(page.getByTestId('show-transport-state')).toHaveText('playing');
}

test('uses a connected layout by default and switches the active template', async ({ page }) => {
  await openShow(page);

  await expect(page.getByTestId('show-template-mandala')).toBeVisible();
  await expect(page.getByTestId('show-template-connected')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Show layout template' })).toBeVisible();
  await expect(page.getByTestId('show-template-connected')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('show-template-mandala')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-template', 'connected');

  await page.getByTestId('show-template-mandala').click();
  await expect(page.getByTestId('show-template-mandala')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-template', 'mandala');
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-frame-size', '675');

  await page.getByTestId('show-template-connected').click();
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-template', 'connected');
});

test('falls back to the Mandala with an inline explanation when no connected pixels are usable', async ({ page }) => {
  await openShow(page);
  await mutateSavedLayout(page, layout => {
    layout.hidden = Object.fromEntries(layout.strips.map((strip: any) => [strip.id, true]));
  });

  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-template', 'mandala');
  await expect(page.getByTestId('show-template-connected')).toBeDisabled();
  await expect(page.getByText(/connected layout.*no visible pixels/i)).toBeVisible();
});

test('connected preview and frames follow split, reversed, and off physical chain addresses', async ({ page }) => {
  await openShow(page);
  await mutateSavedLayout(page, layout => {
    layout.hidden = {};
    const firstId = layout.strips[0].id;
    const secondId = layout.strips[1].id;
    layout.strips = [
      { ...layout.strips[0], pixels: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }], pixelCount: 3 },
      { ...layout.strips[1], pixels: [{ x: 0, y: 100 }, { x: 100, y: 100 }], pixelCount: 2 },
    ];
    layout.patchBoard = {
      chains: [{ id: 'main', rowIds: ['second-reverse', 'off', 'first-tail', 'first-head'] }],
      groups: [],
      patches: [
        { id: 'second-reverse', source: { type: 'strip', stripId: secondId, startLed: 1, endLed: 0 }, output: { mode: 'normal' } },
        { id: 'off', source: { type: 'off', ledCount: 1 }, output: { mode: 'off' } },
        { id: 'first-tail', source: { type: 'strip', stripId: firstId, startLed: 2, endLed: 1 }, output: { mode: 'normal' } },
        { id: 'first-head', source: { type: 'strip', stripId: firstId, startLed: 0, endLed: 0 }, output: { mode: 'normal' } },
      ],
    };
  });

  const stage = page.getByTestId('show-stage');
  await expect(stage).toHaveAttribute('data-template', 'connected');
  await expect(stage).toHaveAttribute('data-frame-size', '6');
  // Canonical physical order starts with the reversed second run, then the
  // off spacer, then the split first run tail-to-head.
  await expect(stage).toHaveAttribute('data-sample-positions', '1.000:1.000,-1.000:1.000,0.000:0.000,1.000:-1.000,0.000:-1.000,-1.000:-1.000');

  await page.getByRole('button', { name: 'Play on the lights' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__streamedFrames().length)).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).__frames.every((message: any) => message.lwPhysical === 1))).toBe(true);
  const streamed = await page.evaluate(() => (window as any).__streamedFrames().at(-1));
  expect(streamed).toHaveLength(6);
  expect(streamed[2]).toBe('000000');
  expect(streamed.filter((pixel: string) => pixel !== '000000').length).toBeGreaterThan(0);
});

test('pausing a loaded song freezes analysis and preview frames, then resumes in place', async ({ page }) => {
  await openShow(page);
  await loadSong(page);

  await expect(page.getByTestId('show-pause')).toHaveText('Pause song');
  await expect(page.getByTestId('show-transport-state')).toHaveText('playing');
  await expect.poll(async () => page.evaluate(() => (window as any).__audioReads)).toBeGreaterThan(2);

  await page.getByTestId('show-pause').click();
  await expect(page.getByTestId('show-pause')).toHaveText('Resume song');
  await expect(page.getByTestId('show-transport-state')).toHaveText('paused');
  const paused = await page.getByTestId('show-stage').evaluate((node: HTMLElement) => ({
    frame: node.dataset.frameVersion,
    reads: (window as any).__audioReads,
  }));
  await page.waitForTimeout(250);
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-frame-version', paused.frame || '');
  expect(await page.evaluate(() => (window as any).__audioReads)).toBe(paused.reads);

  await page.getByTestId('show-pause').click();
  await expect(page.getByTestId('show-transport-state')).toHaveText('playing');
  await expect.poll(async () => page.getByTestId('show-stage').getAttribute('data-frame-version')).not.toBe(paused.frame);
  await expect.poll(async () => page.evaluate(() => (window as any).__audioReads)).toBeGreaterThan(paused.reads);
});

test('a rejected microphone request preserves a paused song and its selected source', async ({ page }) => {
  await openShow(page);
  await loadSong(page, 'still-playing.wav');
  await page.getByTestId('show-pause').click();
  await expect(page.getByTestId('show-transport-state')).toHaveText('paused');

  await page.getByRole('button', { name: 'Microphone' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__micRequests.length)).toBe(1);
  await expect(page.getByTestId('show-pause')).toHaveText('Resume song');
  await expect(page.getByTestId('show-transport-state')).toHaveText('paused');

  await page.evaluate(() => (window as any).__rejectMic('permission denied'));
  await expect(page.getByText(/couldn't use the microphone: permission denied/i)).toBeVisible();
  await expect(page.getByTestId('show-pause')).toHaveText('Resume song');
  await expect(page.getByText(/paused · still-playing\.wav/i)).toBeVisible();
});

test('a late microphone result cannot replace a newer song selection', async ({ page }) => {
  await openShow(page);
  await page.getByRole('button', { name: 'Microphone' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__micRequests.length)).toBe(1);

  await loadSong(page, 'newer.wav');
  await page.evaluate(() => (window as any).__resolveMic());

  await expect(page.getByText(/hearing newer\.wav/i)).toBeVisible();
  await expect(page.getByTestId('show-transport-state')).toHaveText('playing');
  await expect.poll(async () => page.evaluate(() => (window as any).__stoppedMicTracks)).toBe(1);
});

test('a late microphone result cannot leave Quiet mode', async ({ page }) => {
  await openShow(page);
  await page.getByRole('button', { name: 'Microphone' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__micRequests.length)).toBe(1);

  await page.getByRole('button', { name: 'Quiet' }).click();
  await page.evaluate(() => (window as any).__resolveMic());

  await expect(page.getByText(/quiet · choose a sound source/i)).toBeVisible();
  await expect(page.getByTestId('show-pause')).toHaveCount(0);
  await expect.poll(async () => page.evaluate(() => (window as any).__stoppedMicTracks)).toBe(1);
});

test('switching templates stops the old stream and requires an explicit restart before new-size frames', async ({ page }) => {
  await openShow(page);
  await loadSong(page);
  await page.getByRole('button', { name: 'Play on the lights' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__streamedFrames().length)).toBeGreaterThan(0);
  await page.getByTestId('show-pause').click();
  await page.waitForTimeout(120);

  const before = await page.getByTestId('show-stage').evaluate((node: HTMLElement) => ({
    version: Number(node.dataset.frameVersion),
    frames: (window as any).__distinctFrames().length,
    reads: (window as any).__audioReads,
  }));
  await page.getByTestId('show-template-mandala').click();

  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-template', 'mandala');
  await expect.poll(async () => page.getByTestId('show-stage').getAttribute('data-frame-version')).toBe(String(before.version + 1));
  await expect(page.getByRole('button', { name: 'Play on the lights' })).toBeVisible();

  // A template/output-order transition changes the rendering contract. The
  // old stream must stop rather than sending even one frame of the new shape
  // through its stale contract, and its cached keepalive must stay fenced.
  const stoppedFrames = await page.evaluate(() => (window as any).__streamedFrames().length);
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as any).__streamedFrames().length)).toBe(stoppedFrames);
  expect(await page.evaluate(() => (window as any).__distinctFrames().length)).toBe(before.frames);
  await expect(page.getByTestId('show-stage')).toHaveAttribute('data-frame-version', String(before.version + 1));
  expect(await page.evaluate(() => (window as any).__audioReads)).toBe(before.reads);

  // The operator explicitly starts a fresh stream for the new contract. Since
  // the song is paused, no frame moves until they also resume playback.
  await page.getByRole('button', { name: 'Play on the lights' }).click();
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => (window as any).__distinctFrames().length)).toBe(before.frames);
  await page.getByTestId('show-pause').click();
  await expect(page.getByTestId('show-transport-state')).toHaveText('playing');
  await expect.poll(async () => page.evaluate(() => (window as any).__distinctFrames().length)).toBeGreaterThan(before.frames);
  const latest = await page.evaluate(() => (window as any).__distinctFrames().at(-1));
  expect(latest, 'the restarted stream reassembles the new rendering contract').toHaveLength(675);
});

test('pausing with lights active atomically pushes the displayed frame and freezes it', async ({ page }, testInfo) => {
  await openShow(page);
  await loadSong(page);
  await page.getByRole('button', { name: 'Play on the lights' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__streamedFrames().length)).toBeGreaterThan(0);
  await expect(page.getByText('Streaming from Studio · keep this tab visible')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('show-streaming-desktop.png') });
  const beforePauseFrames = await page.evaluate(() => (window as any).__distinctFrames().length);
  await page.getByTestId('show-pause').click();
  const frozen = await page.getByTestId('show-stage').getAttribute('data-frame-hash');
  await expect.poll(async () => page.evaluate(({ beforePauseFrames, frozen }) => {
    const frames = (window as any).__distinctFrames();
    if (frames.length <= beforePauseFrames) return false;
    let hash = 0x811C9DC5;
    for (const pixel of frames.at(-1)) {
      for (let offset = 0; offset < 6; offset += 2) hash = Math.imul(hash ^ Number.parseInt(pixel.slice(offset, offset + 2), 16), 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0') === frozen;
  }, { beforePauseFrames, frozen })).toBe(true);
  // Counting DISTINCT frames retires the old drain window: the copy already in
  // flight when Pause queued the authoritative frozen one, and every keepalive
  // resend behind it, are byte-identical and collapse into that single frame.
  // "Frozen" is therefore "never streams a different frame again", and it now
  // holds across a full keepalive window instead of a 200ms sample.
  const frozenFrames = await page.evaluate(() => (window as any).__distinctFrames().length);
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => (window as any).__distinctFrames().length)).toBe(frozenFrames);
  expect(await page.getByTestId('show-stage').getAttribute('data-frame-hash')).toBe(frozen);
  await page.setViewportSize({ width: 390, height: 844 });
  const stop = page.getByRole('button', { name: 'Stop playing on the lights' });
  await expect(stop).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('paused · fixture.wav')).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Streaming from Studio · keep this tab visible')).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('show-streaming-phone.png') });
  await stop.click();
  await expect(page.getByText('Keep this Studio tab visible during playback')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__showControls)).toContainEqual({ cancelStream: true });
});

test('mobile Show uses one document column with the inspector below the canvas', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openShow(page);

  await expect(page.locator('.room-body').getByText('Live sound', { exact: true })).toBeVisible();
  await expect(page.getByText('Keep this Studio tab visible during playback')).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Play on the lights' })).toBeInViewport({ ratio: 1 });
  await page.mouse.move(5, 75);
  await page.screenshot({ path: testInfo.outputPath('show-idle-phone.png') });
  const layout = await page.evaluate(() => {
    const body = document.querySelector('.sh-body');
    const timeline = document.querySelector('.sh-body > :first-child');
    const inspector = document.querySelector('.sh-insp');
    if (!body || !timeline || !inspector) return null;
    const timelineBox = timeline.getBoundingClientRect();
    const inspectorBox = inspector.getBoundingClientRect();
    return {
      columns: getComputedStyle(body).gridTemplateColumns.split(' ').filter(Boolean).length,
      timelineBottom: timelineBox.bottom,
      inspectorTop: inspectorBox.top,
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  });

  expect(layout).not.toBeNull();
  expect(layout?.columns).toBe(1);
  expect(layout?.inspectorTop).toBeGreaterThanOrEqual((layout?.timelineBottom || 0) - 1);
  expect(layout?.scrollWidth).toBeLessThanOrEqual(layout?.viewportWidth || 0);
});

test('Voices export and restore separately from the editable project', async ({ page, browser }, testInfo) => {
  await openShow(page, { realJsonDownloads: true });
  const project = await readCanonicalShowProject(page);
  await page.getByTestId('show-engine-voices').click();
  const section = page.getByTestId('show-section-voices');
  await expect(section.getByText(/separately from project and library backups/)).toBeVisible();
  await section.getByTestId('show-voice-expand-ground').click();
  await section.getByLabel('Coals').fill('0.34');
  await expect(section.getByLabel('Coals')).toHaveValue('0.34');

  const downloading = page.waitForEvent('download');
  await section.getByRole('button', { name: 'Export Voices' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('lightweaver.voices.json');
  const file = await readFile((await download.path())!, 'utf8');
  const exported = JSON.parse(file);
  expect(exported.projectId).toBe(project.id);
  expect(exported.ground.level).toBe(0.34);

  await page.evaluate(() => { (window as any).__showProjectBlob = null; });
  const after = await readCanonicalShowProject(page);
  expect(cardProjectFingerprint(after)).toBe(cardProjectFingerprint(project));
  expect(after).toEqual(project);

  await loadSong(page);
  await page.getByRole('button', { name: 'Play on the lights' }).click();
  await expect(page.getByRole('button', { name: 'Stop playing on the lights' })).toBeVisible();
  await section.getByTestId('show-voices-file').setInputFiles((await download.path())!);
  const replaceLive = section.getByRole('button', { name: 'Replace Voices' });
  await expect(replaceLive).toBeVisible();
  const framesBeforeReplace = await page.evaluate(() => (window as any).__streamedFrames().length);
  await replaceLive.click();
  await expect(section.getByRole('status')).toHaveText('Voices imported.');
  await expect.poll(() => page.evaluate(() => (window as any).__streamedFrames().length)).toBeGreaterThan(framesBeforeReplace);
  await page.getByRole('button', { name: 'Stop playing on the lights' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__showControls)).toContainEqual({ cancelStream: true });

  const clean = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  try {
    const restore = await clean.newPage();
    await installShowStubs(restore, { seedProject: after });
    await restore.goto(page.url(), { waitUntil: 'domcontentloaded' });
    await expect(restore.getByTestId('show-stage')).toBeVisible();
    expect(await restore.evaluate(() => localStorage.getItem('lw.show.compositions.v1'))).toBeNull();
    await restore.getByTestId('show-engine-voices').click();
    const voices = restore.getByTestId('show-section-voices');
    const savedVoices = () => restore.evaluate(id => (
      JSON.parse(localStorage.getItem('lw.show.compositions.v1') || '{}')[id]?.[0]
    ), project.id);
    await expect.poll(async () => (await savedVoices())?.ground.level).toBe(0.12);
    const starter = await savedVoices();

    const upload = (contents: string) => voices.getByTestId('show-voices-file').setInputFiles({
      name: 'lightweaver.voices.json', mimeType: 'application/json', buffer: Buffer.from(contents),
    });
    const replace = voices.getByRole('button', { name: 'Replace Voices' });
    await upload('{');
    await expect(voices.getByRole('status')).toContainText('valid Voices file');
    await upload(JSON.stringify({ ...exported, projectId: 'other-project' }));
    await expect(voices.getByRole('status')).toContainText('project this Voices file came from');
    await expect(replace).toHaveCount(0);
    expect(await savedVoices()).toEqual(starter);

    const choosing = restore.waitForEvent('filechooser');
    await voices.getByRole('button', { name: 'Import Voices' }).click();
    await (await choosing).setFiles((await download.path())!);
    await expect(replace).toBeVisible();
    expect(await savedVoices()).toEqual(starter);
    await voices.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await savedVoices()).toEqual(starter);

    await upload(file);
    await expect(replace).toBeVisible();
    await restore.getByTestId('show-template-mandala').click();
    await replace.click();
    await expect(voices.getByRole('status')).toContainText('strips in this Voices file are missing');
    expect(await savedVoices()).toEqual(starter);

    await restore.getByTestId('show-template-connected').click();
    await upload(file);
    await expect(replace).toBeVisible();
    await voices.screenshot({ path: testInfo.outputPath('show-voices-replace-phone.png') });
    await replace.click();
    await expect(voices.getByRole('status')).toHaveText('Voices imported.');
    expect(await savedVoices()).toEqual(exported);
    await voices.screenshot({ path: testInfo.outputPath('show-voices-import-phone.png') });

    await restore.reload({ waitUntil: 'domcontentloaded' });
    await restore.getByTestId('show-engine-voices').click();
    await voices.getByTestId('show-voice-expand-ground').click();
    await expect(voices.getByLabel('Coals')).toHaveValue('0.34');
    expect(await savedVoices()).toEqual(exported);
  } finally {
    await clean.close();
  }
  await section.screenshot({ path: testInfo.outputPath('show-voices-export-desktop.png') });
});

// A design bigger than the strip on the desk is the normal state while a piece
// is being designed. Picking one strip sends only that strip to the card, at the
// front of whatever is attached, so the pattern can be seen in real light. The
// screen keeps showing the whole piece, and nothing is installed.
test('one strip of the design can be sent to the card while the screen shows the whole piece', async ({ page }) => {
  await openShow(page);
  await mutateSavedLayout(page, layout => {
    layout.hidden = {};
    layout.strips = [
      { ...layout.strips[0], name: 'Outer circle', pixels: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }], pixelCount: 3 },
      { ...layout.strips[1], name: 'Inner circle', pixels: [{ x: 0, y: 100 }, { x: 100, y: 100 }], pixelCount: 2 },
    ];
    layout.patchBoard = null;
  });

  const stage = page.getByTestId('show-stage');
  await expect(stage).toHaveAttribute('data-frame-size', '5');
  const strips = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}')
    .layout.strips.map((strip: any) => strip.id));
  const [outerId, innerId] = strips;

  await expect(page.getByTestId('show-bench-strip')).toBeVisible();
  await expect(page.getByTestId('show-bench-whole')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId(`show-bench-strip-${outerId}`)).toHaveText('Outer circle · 3');
  await expect(page.getByTestId(`show-bench-strip-${innerId}`)).toHaveText('Inner circle · 2');

  await page.getByRole('button', { name: 'Play on the lights' }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).__streamedFrames().length)).toBeGreaterThan(0);

  // Whole design: every light in the piece carries colour.
  const whole = await page.evaluate(() => (window as any).__streamedFrames().at(-1));
  expect(whole).toHaveLength(5);
  expect(whole.filter((pixel: string) => pixel !== '000000').length).toBe(5);

  // One strip: its two lights move to the front, the rest of the card goes dark.
  await page.getByTestId(`show-bench-strip-${innerId}`).click();
  await expect(page.getByTestId('show-bench-whole')).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(async () => {
    const frame = await page.evaluate(() => (window as any).__streamedFrames().at(-1));
    return frame.slice(2).every((pixel: string) => pixel === '000000') && frame.length === 5;
  }).toBe(true);
  const narrowed = await page.evaluate(() => (window as any).__streamedFrames().at(-1));
  expect(narrowed.filter((pixel: string) => pixel !== '000000').length).toBeLessThanOrEqual(2);

  // The design is untouched — the screen still draws all five lights.
  await expect(stage).toHaveAttribute('data-frame-size', '5');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}')
    .layout.strips.reduce((sum: number, strip: any) => sum + strip.pixelCount, 0));
  expect(saved).toBe(5);

  // Back to the whole design.
  await page.getByTestId('show-bench-whole').click();
  await expect.poll(async () => {
    const frame = await page.evaluate(() => (window as any).__streamedFrames().at(-1));
    return frame.filter((pixel: string) => pixel !== '000000').length;
  }).toBe(5);
});

// Play is one room: Playlist, Scenes, Live sound. Show stays loaded behind
// the other two tabs, so the music the owner started keeps playing.
test('a song keeps playing across the Play room tabs and stops when the owner leaves the room', async ({ page }) => {
  await openShow(page);
  await loadSong(page);

  await page.getByTestId('room-tab-playlist').click();
  await expect(page).toHaveURL(/#screen=playlist/);
  await expect(page.locator('[data-room-pane="show"]')).toBeHidden();
  await page.getByTestId('room-tab-scenes').click();
  await expect(page.getByTestId('show-scenes-tab')).toBeVisible();
  await page.getByTestId('room-tab-live-sound').click();
  await expect(page.getByTestId('show-stage')).toBeVisible();
  await expect(page.getByTestId('show-transport-state')).toHaveText('playing');

  // Leaving Play unmounts Show, which closes the sound exactly as before.
  await page.locator('.rail-item[aria-label="Layout"]').click();
  await expect(page.locator('[data-room-pane="show"]')).toHaveCount(0);

  // Visiting Playlist loads its pattern previews in sandboxed frames, where the
  // spec's init stubs cannot reach storage. Those are the stubs, not Show.
  const errors = capturedPageErrors.get(page) || [];
  errors.splice(0, errors.length, ...errors.filter(text => !/sandboxed and lacks the 'allow-same-origin'/.test(text)));
});
