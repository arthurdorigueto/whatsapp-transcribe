#!/usr/bin/env node
/**
 * Copies the compiled transcribe.cpp wasm backend into the extension's public
 * directory, where WXT serves it unchanged at `engine/`.
 *
 * Three modes:
 *   node packages/engine/scripts/stage-wasm.mjs
 *       Stage an existing native/build/out (fails with a clear message if the
 *       wasm has not been built yet).
 *   node packages/engine/scripts/stage-wasm.mjs --build [--cache DIR] [--jobs N]
 *       Build the wasm first (packages/engine/native/build.sh) and stage it.
 *   node packages/engine/scripts/stage-wasm.mjs --ensure [--cache DIR] [--jobs N]
 *       Reuse native/build/out when the artifacts are there, otherwise build
 *       and stage them. This is what `npm run build` calls, so a checkout can
 *       never produce an extension that is missing the engine.
 *
 * The wasm/glue must keep stable file names: Emscripten locates its binary and
 * pthread helper relative to the glue module's own URL, so hashed asset names
 * (Vite `?url`) would break it.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(ENGINE_ROOT, '..', '..');
const NATIVE_DIR = join(ENGINE_ROOT, 'native');
const NATIVE_OUT = join(NATIVE_DIR, 'build', 'out');
const DEFAULT_OUT = join(REPO_ROOT, 'apps', 'extension', 'public', 'engine');

const SINGLE = ['transcribe.mjs', 'transcribe.wasm'];
const THREADED = ['transcribe-threads.mjs', 'transcribe-threads.wasm'];
const WRAPPER = ['bindings.mjs'];

function parseArgs(argv) {
  const args = {
    build: false,
    ensure: false,
    cache: undefined,
    jobs: undefined,
    out: DEFAULT_OUT,
    check: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--build') args.build = true;
    else if (arg === '--ensure') args.ensure = true;
    else if (arg === '--check') args.check = true;
    else if (arg === '--cache') args.cache = argv[++i];
    else if (arg === '--jobs') args.jobs = argv[++i];
    else if (arg === '--out') args.out = resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node packages/engine/scripts/stage-wasm.mjs [--build | --ensure] ' +
          '[--cache DIR] [--jobs N] [--out DIR] [--check]',
      );
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function fail(message) {
  console.error(`[stage-wasm] ${message}`);
  process.exit(1);
}

function runBuild(args) {
  const command = [
    join(NATIVE_DIR, 'build.sh'),
    ...(args.cache ? ['--cache', args.cache] : []),
    ...(args.jobs ? ['--jobs', String(args.jobs)] : []),
  ];
  console.log(`[stage-wasm] building wasm: ${command.join(' ')}`);
  const result = spawnSync(command[0], command.slice(1), { stdio: 'inherit', cwd: REPO_ROOT });
  if (result.error) fail(`could not run ${command[0]}: ${result.error.message}`);
  if (result.status !== 0) fail(`wasm build failed with exit code ${result.status}`);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function findVersion() {
  const buildScript = readFileSync(join(NATIVE_DIR, 'build.sh'), 'utf8');
  const commit = /TRANSCRIBE_COMMIT="([0-9a-f]{40})"/.exec(buildScript)?.[1] ?? 'unknown';
  const emsdk = /EMSDK_VERSION="([^"]+)"/.exec(buildScript)?.[1] ?? 'unknown';
  return { transcribeCpp: commit, emscripten: emsdk };
}

function copyFile(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  console.log(`[stage-wasm] ${from} -> ${to}`);
}

function copyLicenses(outDir) {
  const licenses = [
    ['licenses/transcribe.cpp-LICENSE', 'licenses/transcribe.cpp-LICENSE'],
    ['licenses/THIRD-PARTY-LICENSES.md', 'licenses/THIRD-PARTY-LICENSES.md'],
    ['licenses/ggml/LICENSE', 'licenses/ggml/LICENSE'],
    ['licenses/miniz/LICENSE', 'licenses/miniz/LICENSE'],
    ['licenses/silero-vad/LICENSE', 'licenses/silero-vad/LICENSE'],
  ];
  for (const [from, to] of licenses) {
    const source = join(NATIVE_DIR, from);
    if (!existsSync(source)) fail(`missing licence file: ${source}`);
    copyFile(source, join(outDir, to));
  }
}

function missingArtifacts() {
  return [
    ...SINGLE.map((file) => join(NATIVE_OUT, file)),
    ...WRAPPER.map((file) => join(NATIVE_DIR, 'wrapper', file)),
  ].filter((path) => !existsSync(path) || statSync(path).size === 0);
}

function checkArtifacts() {
  const missing = missingArtifacts();
  if (missing.length === 0) return;
  fail(
    [
      'the wasm backend is not built yet; missing:',
      ...missing.map((path) => `  - ${path}`),
      '',
      'Build and stage it in one command:',
      '  node packages/engine/scripts/stage-wasm.mjs --build --cache <cache-dir>',
      'or reuse an existing build:',
      '  node packages/engine/scripts/stage-wasm.mjs',
    ].join('\n'),
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.build) {
    runBuild(args);
  } else if (args.ensure) {
    const missing = missingArtifacts();
    if (missing.length > 0) {
      console.log(`[stage-wasm] wasm not built yet (${missing.length} files missing), building`);
      runBuild(args);
    } else {
      console.log('[stage-wasm] reusing the existing native build');
    }
  }
  checkArtifacts();
  if (args.check) {
    console.log('[stage-wasm] artifacts present');
    return;
  }

  mkdirSync(args.out, { recursive: true });
  const staged = [];
  for (const file of SINGLE) {
    copyFile(join(NATIVE_OUT, file), join(args.out, file));
    staged.push(file);
  }
  for (const file of THREADED) {
    const source = join(NATIVE_OUT, file);
    if (!existsSync(source)) {
      console.warn(`[stage-wasm] no ${file}: this build will run single-threaded`);
      continue;
    }
    copyFile(source, join(args.out, file));
    staged.push(file);
  }
  for (const file of WRAPPER) {
    copyFile(join(NATIVE_DIR, 'wrapper', file), join(args.out, file));
    staged.push(file);
  }
  copyLicenses(args.out);

  const files = {};
  for (const file of staged) {
    const path = join(args.out, file);
    files[file] = { bytes: statSync(path).size, sha256: sha256(path) };
  }
  const info = {
    engine: 'transcribe.cpp',
    ...findVersion(),
    threaded: staged.includes('transcribe-threads.wasm'),
    files,
  };
  writeFileSync(join(args.out, 'artifacts.json'), `${JSON.stringify(info, null, 2)}\n`);
  console.log(
    `[stage-wasm] staged ${staged.length} files into ${args.out} ` +
      `(threads: ${info.threaded ? 'yes' : 'no'})`,
  );
}

main();