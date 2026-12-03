#!/usr/bin/env node
// Camera check for the bench strip: take one photo and say what colour the
// lights are. Read-only for the card; it never sends the card anything.
//
//   npm run station:look                     photo + colour of the strip region
//   npm run station:look -- --expect red     exit 1 unless the strip reads red
//   npm run station:look -- --setup          photo only, to choose the region
//   npm run station:look -- --region x,y,w,h save the strip region (pixels)
//
// Photos go to ~/.lightweaver-test-station/looks/. Camera and region are kept
// in ~/.lightweaver-test-station/camera.json.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import { averageRgb, colourName, parseAvfoundationVideo } from './station-lib.mjs';

const STATION_DIR = process.env.LW_STATION_DIR || join(homedir(), '.lightweaver-test-station');
const configFile = join(STATION_DIR, 'camera.json');
const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? true) : null; };

mkdirSync(join(STATION_DIR, 'looks'), { recursive: true });
const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};

if (flag('--region')) {
  const [x, y, w, h] = String(flag('--region')).split(',').map(Number);
  if (![x, y, w, h].every(Number.isInteger)) throw new Error('--region wants x,y,w,h in whole pixels.');
  writeFileSync(configFile, `${JSON.stringify({ ...config, region: { x, y, w, h } }, null, 2)}\n`);
  process.stdout.write(`Saved strip region ${x},${y},${w},${h}.\n`);
  process.exit(0);
}

const listing = spawnSync('ffmpeg', ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { encoding: 'utf8' });
const cams = parseAvfoundationVideo(listing.stderr);
const camera = flag('--camera') ?? config.camera ?? cams[cams.length - 1]?.index;
if (camera == null) { process.stderr.write('No camera found.\n'); process.exit(2); }
if (config.camera == null) writeFileSync(configFile, `${JSON.stringify({ ...config, camera: Number(camera) }, null, 2)}\n`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const jpg = join(STATION_DIR, 'looks', `look-${stamp}.jpg`);
const W = 640, H = 480;
// Let auto exposure settle for a second, then keep one frame.
const shot = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'avfoundation', '-framerate', '30',
  '-video_size', '1280x720', '-i', `${camera}:none`, '-ss', '1.2', '-frames:v', '1', '-vf', `scale=${W}:${H}`, '-y', jpg]);
if (shot.status !== 0) { process.stderr.write(`Camera capture failed: ${String(shot.stderr).trim()}\n`); process.exit(2); }
process.stdout.write(`Photo: ${jpg}\n`);
if (flag('--setup')) {
  process.stdout.write(`Open the photo, find the strip, then: npm run station:look -- --region x,y,w,h (photo is ${W}x${H}).\n`);
  process.exit(0);
}

const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', jpg, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
const avg = averageRgb(raw.stdout, W, config.region);
const name = colourName(avg);
process.stdout.write(`Strip reads ${name} (rgb ${avg.r}, ${avg.g}, ${avg.b})${config.region ? '' : ' over the whole photo; set a region for a real answer'}.\n`);
const expect = flag('--expect');
if (expect && expect !== true && expect !== name) { process.stdout.write(`Expected ${expect}.\n`); process.exit(1); }
