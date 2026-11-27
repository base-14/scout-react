#!/usr/bin/env node
'use strict';
/**
 * Copies the debug ID from a Metro (packager) source map into the
 * Hermes-composed map. react-native/scripts/compose-source-maps.js keeps only
 * the keys it knows, so the composed map — the one to upload, since Hermes
 * stack offsets index it — loses `debugId`. Run this right after composing:
 *
 *   node node_modules/@base-14/scout-react/metro/copy-debug-id.cjs \
 *     <packager.map> <composed.map>
 *
 * Android release builds write the two maps to
 *   android/app/build/intermediates/sourcemaps/react/release/index.android.bundle.packager.map
 *   android/app/build/generated/sourcemaps/react/release/index.android.bundle.map
 */
const fs = require('fs');

function copyDebugId(packagerMapPath, composedMapPath) {
  const packager = JSON.parse(fs.readFileSync(packagerMapPath, 'utf8'));
  const debugId = packager.debugId || packager.debug_id;
  if (typeof debugId !== 'string' || debugId === '') {
    throw new Error(
      `${packagerMapPath} has no debugId: build with withScoutConfig from @base-14/scout-react/metro`,
    );
  }
  const composed = JSON.parse(fs.readFileSync(composedMapPath, 'utf8'));
  composed.debugId = debugId;
  fs.writeFileSync(composedMapPath, JSON.stringify(composed));
  return debugId;
}

module.exports = { copyDebugId };

if (require.main === module) {
  const [packagerMap, composedMap] = process.argv.slice(2);
  if (!packagerMap || !composedMap) {
    process.stderr.write('usage: copy-debug-id.cjs <packager.map> <composed.map>\n');
    process.exit(2);
  }
  try {
    const id = copyDebugId(packagerMap, composedMap);
    process.stdout.write(`debugId ${id} -> ${composedMap}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
