'use strict';
/**
 * Scout Metro integration: gives every release JS bundle a debug ID
 * (TC39 source-map "Debug ID" proposal) so errors can be matched to the exact
 * source map that built them — store builds and OTA updates alike.
 *
 * Expo projects (Expo's serializer already writes debugId into release maps):
 *
 *   // metro.config.js
 *   const { getScoutExpoConfig } = require('@base-14/scout-react/metro');
 *   module.exports = getScoutExpoConfig(__dirname);
 *
 * Bare React Native projects:
 *
 *   const { withScoutConfig } = require('@base-14/scout-react/metro');
 *   module.exports = withScoutConfig(getDefaultConfig(__dirname));
 *
 * Either way every release bundle starts with a one-line prelude that records
 * `new Error().stack` under the bundle's debug ID (see below). For bare
 * React Native, the serializer:
 *   1. prepends a one-line prelude module that records `new Error().stack`
 *      (which names the file the bundle runs from) under the debug ID in
 *      `globalThis.__scoutDebugIds` — the SDK reads it when reporting errors;
 *   2. derives the debug ID from the bundle's code, so the same bundle always
 *      gets the same ID;
 *   3. appends `//# debugId=<id>` to the code and sets `debugId` in the map.
 *
 * Hermes builds compose the Metro map with the hermesc map, and
 * react-native/scripts/compose-source-maps.js drops `debugId`; run
 * `copy-debug-id.cjs` after composing (see that file).
 *
 * Dev bundles are left untouched: the dev server builds their source maps in a
 * separate request that never runs this serializer, so a prelude would shift
 * them.
 */
const crypto = require('crypto');

const DEBUG_ID_MODULE_PATH = '__scout_debug_id__';
// Same length as a UUID, so replacing it never shifts columns on its line.
const DEBUG_ID_PLACEHOLDER = '5c0d0de1-d000-4000-8000-00005c007d1d';

function preludeCode(debugId) {
  return (
    '!function(){try{var g="undefined"!=typeof globalThis?globalThis:"undefined"!=typeof global?global:"undefined"!=typeof self?self:{};' +
    'var s=(new Error).stack;if(s){(g.__scoutDebugIds=g.__scoutDebugIds||{})[s]="' +
    debugId +
    '";}}catch(e){}}();'
  );
}

/** UUID v4-shaped ID from SHA-256 of `code`. */
function debugIdFor(code) {
  const b = crypto.createHash('sha256').update(code).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function countingSet() {
  try {
    const CountingSet = require('metro/src/lib/CountingSet').default;
    return new CountingSet();
  } catch {
    return new Set();
  }
}

/** The prelude as a Metro script module (emitted as-is, covered by the map). */
function createPreludeModule(debugId = DEBUG_ID_PLACEHOLDER) {
  const code = preludeCode(debugId);
  return {
    path: DEBUG_ID_MODULE_PATH,
    dependencies: new Map(),
    inverseDependencies: countingSet(),
    getSource: () => Buffer.from(code),
    output: [
      {
        type: 'js/script/virtual',
        data: { code, lineCount: 1, map: [], functionMap: null },
      },
    ],
  };
}

function metroDefaultSerializer(entryPoint, preModules, graph, options) {
  const baseJSBundle = require('metro/src/DeltaBundler/Serializers/baseJSBundle');
  const bundleToString = require('metro/src/lib/bundleToString');
  return bundleToString(baseJSBundle(entryPoint, preModules, graph, options)).code;
}

function metroSourceMapString(modules, options) {
  return require('metro/src/DeltaBundler/Serializers/sourceMapString').sourceMapString(
    modules,
    options,
  );
}

/** The modules in bundle order, as Metro's Server sorts them for the map. */
function sortedModules(graph, options) {
  const modules = [...graph.dependencies.values()];
  return modules.sort(
    (a, b) => options.createModuleId(a.path) - options.createModuleId(b.path),
  );
}

function withDebugIdInMap(map, debugId) {
  const json = typeof map === 'string' ? JSON.parse(map) : { ...map };
  json.debugId = debugId;
  return JSON.stringify(json);
}

/**
 * Wraps `inner` (Expo's or a custom serializer; null for Metro's default).
 * `deps` overrides Metro internals, for tests.
 */
function createScoutSerializer(inner, deps = {}) {
  const serializeDefault = deps.defaultSerializer || metroDefaultSerializer;
  const sourceMapString = deps.sourceMapString || metroSourceMapString;
  const run = (entryPoint, preModules, graph, options) =>
    inner
      ? inner(entryPoint, preModules, graph, options)
      : serializeDefault(entryPoint, preModules, graph, options);

  return async function scoutSerializer(entryPoint, preModules, graph, options) {
    if (options && options.dev) {
      return run(entryPoint, preModules, graph, options);
    }
    const modules = [createPreludeModule(), ...preModules];
    const out = await run(entryPoint, modules, graph, options);
    const rawCode = typeof out === 'string' ? out : out.code;
    const debugId = debugIdFor(rawCode);
    const code = `${rawCode.split(DEBUG_ID_PLACEHOLDER).join(debugId)}\n//# debugId=${debugId}`;
    const map =
      typeof out !== 'string' && out.map != null
        ? out.map
        : sourceMapString([...modules, ...sortedModules(graph, options)], {
            excludeSource: options.excludeSource,
            processModuleFilter: options.processModuleFilter,
            shouldAddToIgnoreList: options.shouldAddToIgnoreList,
            getSourceUrl: options.getSourceUrl,
          });
    return { code, map: withDebugIdInMap(map, debugId) };
  };
}

/**
 * Expo marks its serializer: getDefaultConfig's outer wrapper carries
 * `__originalSerializer`, the inner one `__expoSerializer`.
 */
function isExpoSerializer(serializer) {
  return (
    !!serializer &&
    (serializer.__expoSerializer === true || '__originalSerializer' in serializer)
  );
}

/** Returns `config` with its serializer wrapped by the Scout debug-ID serializer. */
function withScoutConfig(config, deps) {
  const serializer = (config && config.serializer) || {};
  if (isExpoSerializer(serializer.customSerializer)) {
    // Expo's serializer has output modes (e.g. the asset list `expo export:embed`
    // uses) that a wrapper can't post-process; Expo exposes a pre-module hook
    // that receives its own debug ID instead.
    throw new Error(
      '@base-14/scout-react/metro: this is an Expo Metro config — use ' +
        'getScoutExpoConfig(__dirname) instead of withScoutConfig(getDefaultConfig(__dirname))',
    );
  }
  return {
    ...config,
    serializer: {
      ...serializer,
      customSerializer: createScoutSerializer(serializer.customSerializer || null, deps),
    },
  };
}

/**
 * Expo `unstable_beforeAssetSerializationPlugins` entry: prepends the prelude
 * carrying the debug ID Expo computed for this bundle (and writes into its
 * source map). Expo passes no ID for dev bundles or inline maps.
 */
function scoutExpoSerializerPlugin({ premodules, debugId }) {
  if (!debugId) return premodules;
  return [createPreludeModule(debugId), ...premodules];
}

/**
 * Expo's `getDefaultConfig` with the Scout debug-ID plugin added after any
 * plugins the caller passes. `deps.getDefaultConfig` overrides Expo's, for tests.
 */
function getScoutExpoConfig(projectRoot, options = {}, deps = {}) {
  const getDefaultConfig =
    deps.getDefaultConfig ||
    require(require.resolve('expo/metro-config', { paths: [projectRoot] })).getDefaultConfig;
  return getDefaultConfig(projectRoot, {
    ...options,
    unstable_beforeAssetSerializationPlugins: [
      ...(options.unstable_beforeAssetSerializationPlugins || []),
      scoutExpoSerializerPlugin,
    ],
  });
}

module.exports = {
  getScoutExpoConfig,
  scoutExpoSerializerPlugin,
  withScoutConfig,
  createScoutSerializer,
  debugIdFor,
  DEBUG_ID_PLACEHOLDER,
  DEBUG_ID_MODULE_PATH,
};
