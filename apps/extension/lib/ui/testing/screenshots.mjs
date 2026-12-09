#!/usr/bin/env node
/**
 * Screenshot harness for the popup and the inline transcript.
 *
 * Starts the Vite harness on port 5180, drives headless Chrome over the local
 * pages and writes light/dark PNGs to `<project>/.cache/design/shots`.
 * Everything is synthetic: the fake UI transport and the mock WhatsApp chat.
 *
 *   node lib/ui/testing/screenshots.mjs            # from apps/extension
 *   CHROME_PATH=/path/to/chrome node ...           # override the browser
 *   SHOTS_DIR=/tmp/shots node ...                  # override the output
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const extensionDir = resolve(here, '../../..');
const repoRoot = resolve(extensionDir, '../..');
const shotsDir = process.env.SHOTS_DIR ?? resolve(repoRoot, '../../.cache/design/shots');
const port = 5180;
const baseUrl = `http://127.0.0.1:${port}`;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((entry) => typeof entry === 'string' && entry !== '');

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Chrome not found. Set CHROME_PATH (tried: ${CHROME_CANDIDATES.join(', ')}).`);
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolvePromise(output);
      else reject(new Error(`${command} exited with ${code}\n${output.slice(-4000)}`));
    });
  });
}

async function waitForServer(url, timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Vite is still booting.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
  }
  throw new Error(`Harness did not answer on ${url}`);
}

const VIEWPORT = {
  popup: { width: 440, height: 600 },
  chat: { width: 1360, height: 920 },
};

const SHOTS = [
  { name: 'popup-first-run', page: 'harness', query: 'scenario=fresh', viewport: 'popup' },
  { name: 'popup-transcripts', page: 'harness', query: 'tab=transcripts', viewport: 'popup' },
  { name: 'popup-transcripts-sender', page: 'harness', query: 'tab=transcripts&group=sender', viewport: 'popup' },
  { name: 'popup-models', page: 'harness', query: 'tab=models', viewport: 'popup' },
  { name: 'popup-settings', page: 'harness', query: 'tab=settings', viewport: 'popup' },
  { name: 'whatsapp-chat', page: 'mock-whatsapp', viewport: 'chat' },
];

const THEMES = ['light', 'dark'];

async function main() {
  const chrome = findChrome();
  const vite = resolve(repoRoot, 'node_modules/.bin/vite');
  if (!existsSync(vite)) throw new Error(`Vite not found at ${vite}; run npm install first.`);

  await mkdir(shotsDir, { recursive: true });
  const profile = await mkdtemp(join(tmpdir(), 'wts-shots-'));

  const server = spawn(
    vite,
    ['--config', 'lib/ui/testing/vite.config.ts', '--host', '127.0.0.1', '--strictPort'],
    {
      cwd: extensionDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BROWSER: 'none' },
      // Own process group, so a wrapper or watcher child cannot outlive us.
      detached: true,
    },
  );
  let serverLog = '';
  server.stdout.on('data', (chunk) => {
    serverLog += chunk;
  });
  server.stderr.on('data', (chunk) => {
    serverLog += chunk;
  });

  try {
    await Promise.race([
      waitForServer(`${baseUrl}/harness.html`),
      new Promise((_, reject) => {
        server.once('exit', (code) =>
          reject(new Error(`Vite exited with ${code}\n${serverLog.slice(-2000)}`)),
        );
      }),
    ]);
    console.log(`harness on ${baseUrl}, Chrome: ${chrome}`);

    for (const shot of SHOTS) {
      const viewport = VIEWPORT[shot.viewport];
      for (const theme of THEMES) {
        const params = new URLSearchParams(shot.query ?? '');
        params.set('theme', theme);
        params.set('devbar', '0');
        const target = `${baseUrl}/${shot.page}.html?${params.toString()}${shot.hash === undefined ? '' : `#${shot.hash}`}`;
        const output = join(shotsDir, `${shot.name}-${theme}.png`);
        await run(chrome, [
          '--headless=new',
          '--disable-gpu',
          '--hide-scrollbars',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-extensions',
          '--disable-background-networking',
          '--run-all-compositor-stages-before-draw',
          '--virtual-time-budget=6000',
          '--force-device-scale-factor=2',
          `--user-data-dir=${profile}`,
          `--window-size=${viewport.width},${viewport.height}`,
          `--screenshot=${output}`,
          target,
        ]);
        console.log(`wrote ${output}`);
      }
    }
  } finally {
    await stop(server);
    await rm(profile, { recursive: true, force: true });
  }

  if (serverLog.includes('error')) console.error(serverLog.slice(-2000));
}

/** SIGTERM, then SIGKILL the whole group: a stale server would lock the port. */
async function stop(child) {
  if (child.exitCode !== null) return;
  const dead = new Promise((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise(false), 1500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise(true);
    });
  });
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  if (await dead) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});