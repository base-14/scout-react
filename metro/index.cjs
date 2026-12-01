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

/**
 * Metro internals from the app's Metro: `metro/private/*` (newer Metro exposes
 * only that), then `metro/src/*` for older releases.
 */
function requireMetro(rel) {
  try {
    return require('metro/private/' + rel);
  } catch (e) {
    if (!e || (e.code !== 'MODULE_NOT_FOUND' && e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED')) throw e;
    return require('metro/src/' + rel);
  }
}

function countingSet() {
  try {
    const CountingSet = requireMetro('lib/CountingSet').default;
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
        // One mapping (line 1, column 0 to itself), so the prelude keeps its
        // source through Hermes composition: copy-debug-id and the upload can
        // then see it was injected.
        data: { code, lineCount: 1, map: [[1, 0, 1, 0]], functionMap: null },
      },
    ],
  };
}

function metroDefaultSerializer(entryPoint, preModules, graph, options) {
  const baseJSBundle = requireMetro('DeltaBundler/Serializers/baseJSBundle');
  const bundleToString = requireMetro('lib/bundleToString');
  return bundleToString(baseJSBundle(entryPoint, preModules, graph, options)).code;
}

function metroSourceMapString(modules, options) {
  return requireMetro('DeltaBundler/Serializers/sourceMapString').sourceMapString(modules, options);
}

/** A debug ID already in a map (another tool's, e.g. Sentry's), or undefined. */
function existingDebugId(map) {
  if (map == null) return undefined;
  try {
    const json = typeof map === 'string' ? JSON.parse(map) : map;
    const id = json.debugId || json.debug_id;
    return typeof id === 'string' && id !== '' ? id : undefined;
  } catch {
    return undefined;
  }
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
  const warn = deps.warn || ((m) => console.warn(m));
  const run = (entryPoint, preModules, graph, options) =>
    inner
      ? inner(entryPoint, preModules, graph, options)
      : serializeDefault(entryPoint, preModules, graph, options);

  const stamp = async (entryPoint, preModules, graph, options) => {
    const modules = [createPreludeModule(), ...preModules];
    const out = await run(entryPoint, modules, graph, options);
    const rawCode = typeof out === 'string' ? out : out && out.code;
    if (typeof rawCode !== 'string' || !rawCode.includes(DEBUG_ID_PLACEHOLDER)) {
      throw new Error('the serializer did not emit the prelude');
    }
    // Another tool (e.g. Sentry) may have given the bundle its debug ID already:
    // keep it, so both tools agree on one ID.
    const given = typeof out === 'string' ? undefined : existingDebugId(out.map);
    const debugId = given || debugIdFor(rawCode);
    let code = rawCode.split(DEBUG_ID_PLACEHOLDER).join(debugId);
    if (!/\/\/# debugId=/.test(code)) code += `\n//# debugId=${debugId}`;
    const map =
      typeof out !== 'string' && out.map != null
        ? out.map
        : sourceMapString([...modules, ...sortedModules(graph, options)], {
            excludeSource: options.excludeSource,
            processModuleFilter: options.processModuleFilter,
            shouldAddToIgnoreList: options.shouldAddToIgnoreList,
            getSourceUrl: options.getSourceUrl,
          });
    return { code, map: given ? map : withDebugIdInMap(map, debugId) };
  };

  return async function scoutSerializer(entryPoint, preModules, graph, options) {
    if (options && options.dev) {
      return run(entryPoint, preModules, graph, options);
    }
    try {
      return await stamp(entryPoint, preModules, graph, options);
    } catch (e) {
      // A debug ID is never worth a broken build: bundle as if the plugin were off.
      warn(
        '@base-14/scout-react/metro: could not add a debug ID (' + (e && e.message) + '); ' +
          'bundling without one. Errors from this build match source maps by app version and build only.',
      );
      return run(entryPoint, preModules, graph, options);
    }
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
