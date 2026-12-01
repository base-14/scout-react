import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { debugIdsForStack } from './core/debug-ids';

const require = createRequire(import.meta.url);
const metro = require('../metro/index.cjs');
const { copyDebugId } = require('../metro/copy-debug-id.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Mod = { path: string; output: { type: string; data: { code: string } }[] };

// A stand-in for Metro's/Expo's serializer: concatenates pre-module code and
// returns a string (Metro then builds the map itself) or { code, map }.
const joinCode = (preModules: Mod[]) =>
  [...preModules.map((m) => m.output[0]?.data.code), '__d(function(){/* app */});'].join('\n');
const stringSerializer = async (_e: string, preModules: Mod[]) => joinCode(preModules);
const objectSerializer = async (_e: string, preModules: Mod[]) => ({
  code: joinCode(preModules),
  map: JSON.stringify({ version: 3, sources: ['app.js'], names: [], mappings: 'AAAA' }),
});
const fakeSourceMap = (modules: Mod[]) =>
  JSON.stringify({ version: 3, sources: modules.map((m) => m.path), names: [], mappings: '' });

const release = { dev: false, createModuleId: () => 0 };
const graph = { dependencies: new Map() };

async function serialize(inner: unknown, options: object = release) {
  const serializer = metro.createScoutSerializer(inner, { sourceMapString: fakeSourceMap });
  return serializer('index.js', [], graph, options);
}

describe('Scout Metro serializer', () => {
  it('gives a release bundle a debug ID: prelude, //# debugId= and map.debugId', async () => {
    const out = await serialize(stringSerializer);
    const map = JSON.parse(out.map);
    expect(map.debugId).toMatch(UUID);
    expect(out.code.endsWith(`\n//# debugId=${map.debugId}`)).toBe(true);
    expect(out.code).toContain(`"${map.debugId}"`);
    expect(out.code).not.toContain(metro.DEBUG_ID_PLACEHOLDER);
    // The prelude is a real pre-module, so Metro's map covers its lines.
    expect(map.sources[0]).toBe('__scout_debug_id__');
  });

  it('derives the ID from the bundle, so the same bundle always gets the same ID', async () => {
    const a = JSON.parse((await serialize(stringSerializer)).map).debugId;
    const b = JSON.parse((await serialize(stringSerializer)).map).debugId;
    const other = async (_e: string, pre: Mod[]) => joinCode(pre) + '\n__d(function(){/* changed */});';
    const c = JSON.parse((await serialize(other)).map).debugId;
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  it("keeps an inner serializer's own map and adds the debug ID to it", async () => {
    const out = await serialize(objectSerializer);
    const map = JSON.parse(out.map);
    expect(map.sources).toEqual(['app.js']);
    expect(map.debugId).toMatch(UUID);
  });

  it('serializes with Metro defaults when there is no inner serializer', async () => {
    const calls: unknown[] = [];
    const serializer = metro.createScoutSerializer(null, {
      sourceMapString: fakeSourceMap,
      defaultSerializer: (_e: string, pre: Mod[]) => {
        calls.push(pre);
        return joinCode(pre);
      },
    });
    const out = await serializer('index.js', [], graph, release);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(out.map).debugId).toMatch(UUID);
  });

  it('leaves dev bundles untouched (the dev server builds their maps separately)', async () => {
    const out = await serialize(stringSerializer, { ...release, dev: true });
    expect(out).toBe(joinCode([]));
  });

  it('registers the ID at runtime under the stack it was loaded from', async () => {
    const out = await serialize(stringSerializer);
    const id = JSON.parse(out.map).debugId;
    const prelude = out.code.split('\n')[0];
    const g = globalThis as { __scoutDebugIds?: Record<string, string> };
    try {
      new Function(prelude)();
      const [loadStack, registered] = Object.entries(g.__scoutDebugIds ?? {})[0] ?? [];
      expect(registered).toBe(id);
      expect(typeof loadStack).toBe('string');
      // The runtime side can turn that registration back into file → ID.
      const file = 'index.android.bundle';
      const registry = { [`Error\n    at global (address at ${file}:1:5)`]: id };
      expect(debugIdsForStack(`E\n    at f (address at ${file}:1:9)`, registry)).toEqual({ [file]: id });
    } finally {
      delete g.__scoutDebugIds;
    }
  });
});

describe('Scout Metro serializer never breaks a build', () => {
  it('falls back to the normal bundle, with a warning, when a debug-ID step fails', async () => {
    const warnings: string[] = [];
    const serializer = metro.createScoutSerializer(stringSerializer, {
      sourceMapString: () => {
        throw new Error('metro internals moved');
      },
      warn: (m: string) => warnings.push(m),
    });
    const out = await serializer('index.js', [], graph, release);
    expect(out).toBe(joinCode([]));
    expect(warnings.join(' ')).toMatch(/could not add a debug ID.*metro internals moved/);
  });

  it('falls back when the inner serializer drops the prelude', async () => {
    const warnings: string[] = [];
    const dropping = async () => '__d(function(){/* app */});';
    const serializer = metro.createScoutSerializer(dropping, { sourceMapString: fakeSourceMap, warn: (m: string) => warnings.push(m) });
    const out = await serializer('index.js', [], graph, release);
    expect(out).toBe('__d(function(){/* app */});');
    expect(warnings.join(' ')).toMatch(/prelude/);
  });

  it("reuses a debugId another tool (e.g. Sentry) already wrote, instead of overwriting it", async () => {
    const sentry = async (_e: string, pre: Mod[]) => ({
      code: joinCode(pre) + '\n//# debugId=11111111-2222-4333-8444-555555555555',
      map: JSON.stringify({ version: 3, sources: [], names: [], mappings: '', debugId: '11111111-2222-4333-8444-555555555555' }),
    });
    const out = await metro.createScoutSerializer(sentry, { sourceMapString: fakeSourceMap })('index.js', [], graph, release);
    expect(JSON.parse(out.map).debugId).toBe('11111111-2222-4333-8444-555555555555');
    expect(out.code).toContain('"11111111-2222-4333-8444-555555555555"');
    expect(out.code.match(/\/\/# debugId=/g)).toHaveLength(1);
  });
});

describe('the prelude module', () => {
  it('maps its line to itself, so its source survives into the Hermes-composed map', () => {
    const [pre] = metro.scoutExpoSerializerPlugin({ graph, premodules: [], debugId: 'a3e9d0c4-7b21-4f6e-8d55-91c0b2e7f6a8' });
    expect(pre.output[0].data.map.length).toBeGreaterThan(0);
  });
});

describe('withScoutConfig', () => {
  it('wraps the existing serializer (e.g. Expo’s) and keeps the rest of the config', async () => {
    const config = {
      resolver: { sourceExts: ['js', 'sql'] },
      serializer: { customSerializer: stringSerializer, processModuleFilter: () => true },
    };
    const wrapped = metro.withScoutConfig(config, { sourceMapString: fakeSourceMap });
    expect(wrapped.resolver).toBe(config.resolver);
    expect(wrapped.serializer.processModuleFilter).toBe(config.serializer.processModuleFilter);
    const out = await wrapped.serializer.customSerializer('index.js', [], graph, release);
    expect(JSON.parse(out.map).debugId).toMatch(UUID);
    expect(config.serializer.customSerializer).toBe(stringSerializer);
  });
});

describe('Expo integration', () => {
  const ID = 'a3e9d0c4-7b21-4f6e-8d55-91c0b2e7f6a8';
  const premodule = { path: 'polyfill.js', output: [{ type: 'js/script', data: { code: 'p()' } }] };

  it("registers Expo's own debug ID in a prelude ahead of the other pre-modules", () => {
    const out = metro.scoutExpoSerializerPlugin({ graph, premodules: [premodule], debugId: ID });
    expect(out).toHaveLength(2);
    expect(out[0].path).toBe('__scout_debug_id__');
    expect(out[0].output[0].type).toBe('js/script/virtual');
    expect(out[0].output[0].data.code).toContain(`"${ID}"`);
    expect(out[0].output[0].data.code).not.toContain(metro.DEBUG_ID_PLACEHOLDER);
    expect(out[1]).toBe(premodule);
  });

  it('adds nothing when Expo has no debug ID (dev server, inline maps)', () => {
    const premodules = [premodule];
    expect(metro.scoutExpoSerializerPlugin({ graph, premodules, debugId: undefined })).toBe(premodules);
  });

  it('getScoutExpoConfig passes the plugin to Expo after the caller’s own plugins', () => {
    const calls: { projectRoot: string; options: { unstable_beforeAssetSerializationPlugins: unknown[]; mode?: string } }[] = [];
    const own = () => [];
    const getDefaultConfig = (projectRoot: string, options: never) => {
      calls.push({ projectRoot, options });
      return { serializer: {} };
    };
    metro.getScoutExpoConfig('/app', { mode: 'exotic', unstable_beforeAssetSerializationPlugins: [own] }, { getDefaultConfig });
    expect(calls[0]?.projectRoot).toBe('/app');
    expect(calls[0]?.options.mode).toBe('exotic');
    expect(calls[0]?.options.unstable_beforeAssetSerializationPlugins).toEqual([own, metro.scoutExpoSerializerPlugin]);
  });

  it('withScoutConfig refuses an Expo serializer and points to getScoutExpoConfig', () => {
    // getDefaultConfig's serializer is wrapped once more and only carries
    // __originalSerializer (checked against @expo/metro-config 0.20).
    const fromGetDefaultConfig = Object.assign(async () => '', { __originalSerializer: null });
    const inner = Object.assign(async () => '', { __expoSerializer: true });
    for (const customSerializer of [fromGetDefaultConfig, inner]) {
      expect(() => metro.withScoutConfig({ serializer: { customSerializer } })).toThrow(/getScoutExpoConfig/);
    }
  });
});

describe('copyDebugId (Metro map → Hermes-composed map)', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  const write = (name: string, json: object) => {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify(json));
    return p;
  };

  it('copies the debug ID the composition dropped', () => {
    dir = mkdtempSync(join(tmpdir(), 'scout-debug-id-'));
    const id = 'a3e9d0c4-7b21-4f6e-8d55-91c0b2e7f6a8';
    const packager = write('packager.map', { version: 3, debugId: id, mappings: '' });
    const composed = write('composed.map', { version: 3, mappings: '', x_hermes_function_offsets: {} });
    expect(copyDebugId(packager, composed)).toBe(id);
    const out = JSON.parse(readFileSync(composed, 'utf8'));
    expect(out.debugId).toBe(id);
    expect(out.x_hermes_function_offsets).toEqual({});
  });

  it('warns when the Metro map has a debug ID but no prelude (it was stripped or never added)', () => {
    dir = mkdtempSync(join(tmpdir(), 'scout-debug-id-'));
    const id = 'a3e9d0c4-7b21-4f6e-8d55-91c0b2e7f6a8';
    const packager = write('packager.map', { version: 3, debugId: id, sources: ['index.js'], mappings: '' });
    const composed = write('composed.map', { version: 3, mappings: '' });
    const warnings: string[] = [];
    expect(copyDebugId(packager, composed, { warn: (m: string) => warnings.push(m) })).toBe(id);
    expect(warnings.join(' ')).toMatch(/prelude/);
  });

  it('stays quiet when the prelude is there', () => {
    dir = mkdtempSync(join(tmpdir(), 'scout-debug-id-'));
    const packager = write('packager.map', { version: 3, debugId: 'x', sources: ['__scout_debug_id__', 'index.js'], mappings: '' });
    const composed = write('composed.map', { version: 3, mappings: '' });
    const warnings: string[] = [];
    copyDebugId(packager, composed, { warn: (m: string) => warnings.push(m) });
    expect(warnings).toEqual([]);
  });

  it('refuses a Metro map without a debug ID (plugin not configured)', () => {
    dir = mkdtempSync(join(tmpdir(), 'scout-debug-id-'));
    const packager = write('packager.map', { version: 3, mappings: '' });
    const composed = write('composed.map', { version: 3, mappings: '' });
    expect(() => copyDebugId(packager, composed)).toThrow(/withScoutConfig/);
  });
});
