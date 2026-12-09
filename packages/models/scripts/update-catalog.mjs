#!/usr/bin/env node
/**
 * Refreshes the bundled Handy catalog snapshot.
 *
 * Usage:
 *   npm run update-catalog            # fetch the latest npm release and write
 *   npm run update-catalog -- --check # fail if the snapshot is behind
 *
 * Only jsDelivr is contacted. No dependencies: Node 20+ fetch + fs. The
 * downloaded catalog is validated for schema 2 and the source provenance is
 * written next to it, so `catalog-source.json` never lies about where the
 * snapshot came from.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUPPORTED_SCHEMA = 2;
const PACKAGE_NAME = '@handy-computer/models';
const LATEST_PACKAGE_URL = `https://cdn.jsdelivr.net/npm/${PACKAGE_NAME}@latest/package.json`;

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = dirname(scriptDirectory);
const catalogDirectory = join(packageDirectory, 'src', 'catalog');
const catalogPath = join(catalogDirectory, 'catalog.json');
const sourcePath = join(catalogDirectory, 'catalog-source.json');

const checkOnly = process.argv.includes('--check');

async function getJson(url) {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    redirect: 'follow',
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed with HTTP ${response.status}`);
  }
  return response.json();
}

function assertCatalog(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Catalog is not an object');
  }
  if (value.schema !== SUPPORTED_SCHEMA) {
    throw new Error(`Unsupported catalog schema ${value.schema}; expected ${SUPPORTED_SCHEMA}`);
  }
  if (!Array.isArray(value.models) || value.models.length === 0) {
    throw new Error('Catalog has no models');
  }
  if (typeof value.transcribeCpp !== 'string') {
    throw new Error('Catalog is missing transcribeCpp');
  }
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function writeAtomically(path, contents) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, contents, 'utf8');
  await rename(temporary, path);
}

async function main() {
  const pkg = await getJson(LATEST_PACKAGE_URL);
  if (typeof pkg.version !== 'string') {
    throw new Error('npm package metadata is missing a version');
  }

  const versionedBase = `https://cdn.jsdelivr.net/npm/${PACKAGE_NAME}@${pkg.version}`;
  const catalog = await getJson(`${versionedBase}/catalog.json`);
  assertCatalog(catalog);

  const current = await readJson(catalogPath);
  const currentSource = await readJson(sourcePath);
  const sameCatalog = JSON.stringify(current) === JSON.stringify(catalog);
  const sameVersion = currentSource?.npmVersion === pkg.version;

  if (checkOnly) {
    if (sameCatalog && sameVersion) {
      console.log(`up to date: ${PACKAGE_NAME}@${pkg.version} (${catalog.models.length} models)`);
      return;
    }
    console.error(
      `outdated: bundled ${currentSource?.npmVersion ?? 'unknown'}, latest ${pkg.version}`,
    );
    process.exitCode = 1;
    return;
  }

  if (sameCatalog && sameVersion) {
    console.log(`unchanged: ${PACKAGE_NAME}@${pkg.version}`);
    return;
  }

  const source = {
    source: `${versionedBase}/catalog.json`,
    upstreamRepository: 'https://github.com/cjpais/Handy',
    upstreamCommit: null,
    npmPackage: PACKAGE_NAME,
    npmVersion: pkg.version,
    fetchedAt: new Date().toISOString(),
    schema: catalog.schema,
    upstreamTranscribeCpp: catalog.transcribeCpp,
    note: 'Snapshot of the Handy model catalog fetched from the npm package. Refresh with `npm run update-catalog`; do not edit by hand.',
  };

  await writeAtomically(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
  await writeAtomically(sourcePath, `${JSON.stringify(source, null, 2)}\n`);
  console.log(
    `updated: ${PACKAGE_NAME}@${pkg.version}, ${catalog.models.length} models, transcribe.cpp ${catalog.transcribeCpp}`,
  );
}

main().catch((error) => {
  console.error(`update-catalog failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});