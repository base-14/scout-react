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

  it('refuses a Metro map without a debug ID (plugin not configured)', () => {
    dir = mkdtempSync(join(tmpdir(), 'scout-debug-id-'));
    const packager = write('packager.map', { version: 3, mappings: '' });
    const composed = write('composed.map', { version: 3, mappings: '' });
    expect(() => copyDebugId(packager, composed)).toThrow(/withScoutConfig/);
  });
});
