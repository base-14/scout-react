import { describe, expect, it } from 'vitest';
import { debugIdsForStack, stackFiles } from './debug-ids';

// Stack shapes captured from real release builds (Pokedex example app, axi).
const ANDROID_STORE = 'index.android.bundle';
const IOS_STORE =
  '/Users/dev/Library/Developer/CoreSimulator/Devices/AFC5/data/Containers/Bundle/Application/E929/pokedex.app/main.jsbundle';
const ANDROID_OTA = '/data/data/com.lagom/files/bundle-store/01a21412-22db-77d1-97e7-f13465678f1c/index.android.bundle';

const STORE_ID = '6f1c2a90-3b5e-4d7a-9c11-2e8b7d4f0a13';
const OTA_ID = 'a3e9d0c4-7b21-4f6e-8d55-91c0b2e7f6a8';

// What the Metro prelude records: `new Error().stack` at bundle load.
const preludeStack = (file: string) => `Error\n    at global (address at ${file}:1:217)`;

describe('stackFiles', () => {
  it('reads Hermes bytecode frames, named and unnamed', () => {
    const stack = [
      'RangeError: Invalid base stat for missingno: -1',
      `    at statPercent (address at ${IOS_STORE}:1:4358745)`,
      '    at map (native)',
      `    at address at ${ANDROID_OTA}:1:567018`,
    ].join('\n');
    expect(stackFiles(stack)).toEqual([IOS_STORE, ANDROID_OTA]);
  });

  it('reads V8/JSC and Safari/Firefox frames', () => {
    const stack = [
      'Error: boom',
      '    at onPress (http://10.0.2.2:8081/index.bundle?platform=android:120:7)',
      '    at http://localhost:8081/main.bundle:3:9',
      'checkout@https://app.example.com/static/js/main.abc.js:1:2345',
    ].join('\n');
    expect(stackFiles(stack)).toEqual([
      'http://10.0.2.2:8081/index.bundle?platform=android',
      'http://localhost:8081/main.bundle',
      'https://app.example.com/static/js/main.abc.js',
    ]);
  });

  it('skips native and engine-internal frames', () => {
    expect(stackFiles('Error\n    at map (native)\n    at apply (native)')).toEqual([]);
  });
});

describe('debugIdsForStack', () => {
  const registry = {
    [preludeStack(ANDROID_STORE)]: STORE_ID,
    [preludeStack(ANDROID_OTA)]: OTA_ID,
  };

  it('maps each bundle file in the stack to the debug ID its prelude registered', () => {
    const stack = [
      'TypeError: boom',
      `    at checkout (address at ${ANDROID_OTA}:1:120)`,
      `    at anonymous (address at ${ANDROID_STORE}:1:9945)`,
    ].join('\n');
    expect(debugIdsForStack(stack, registry)).toEqual({
      [ANDROID_OTA]: OTA_ID,
      [ANDROID_STORE]: STORE_ID,
    });
  });

  it('only reports bundles that appear in the stack', () => {
    const stack = `TypeError: boom\n    at checkout (address at ${ANDROID_STORE}:1:9945)`;
    expect(debugIdsForStack(stack, registry)).toEqual({ [ANDROID_STORE]: STORE_ID });
  });

  it('returns undefined without a registry, a stack, or any match', () => {
    const stack = `TypeError: boom\n    at checkout (address at ${ANDROID_STORE}:1:9945)`;
    expect(debugIdsForStack(stack, undefined)).toBeUndefined();
    expect(debugIdsForStack('', registry)).toBeUndefined();
    expect(debugIdsForStack(`E\n    at f (address at ${IOS_STORE}:1:2)`, registry)).toBeUndefined();
  });

  it('ignores registry entries it cannot read', () => {
    const messy = {
      'not a stack': STORE_ID,
      [preludeStack(ANDROID_STORE)]: 42 as unknown as string,
      [preludeStack(ANDROID_OTA)]: OTA_ID,
    };
    const stack = [
      'TypeError: boom',
      `    at a (address at ${ANDROID_OTA}:1:1)`,
      `    at b (address at ${ANDROID_STORE}:1:2)`,
    ].join('\n');
    expect(debugIdsForStack(stack, messy)).toEqual({ [ANDROID_OTA]: OTA_ID });
  });
});
