import { beforeEach, describe, expect, it } from 'vitest';
import { Scout } from './scout';
import { ATTR } from './attributes';
import { SPAN } from './spans';
import { HeldOtaId, normalizeOtaId, OTA_ID_MAX_LENGTH } from './ota-id';
import { makeRecorder, memoryPlatform, type Recorder } from '../test/recorder';

const UPDATE = '0193a5c2-7e41-7b3c-9d10-4f2a8e6b1c55';

async function makeScout(overrides: Record<string, unknown> = {}) {
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
      ...overrides,
    } as never,
    memoryPlatform(),
  );
  await s.bootstrap();
  return s;
}

describe('the attribute name', () => {
  it('is scout.ota.id, outside the OpenTelemetry-owned app.* namespace', () => {
    expect(ATTR.SCOUT_OTA_ID).toBe('scout.ota.id');
  });
});

describe('normalizeOtaId', () => {
  it('keeps an ID, trimmed', () => {
    expect(normalizeOtaId(UPDATE)).toBe(UPDATE);
    expect(normalizeOtaId(`  ${UPDATE}\n`)).toBe(UPDATE);
    expect(normalizeOtaId('v42')).toBe('v42');
  });

  it('treats no ID as none', () => {
    expect(normalizeOtaId(undefined)).toBeUndefined();
    expect(normalizeOtaId(null)).toBeUndefined();
    expect(normalizeOtaId('')).toBeUndefined();
    expect(normalizeOtaId('   ')).toBeUndefined();
  });

  it('treats the all-zero UUID as none (what HotUpdater reports in debug builds)', () => {
    expect(normalizeOtaId('00000000-0000-0000-0000-000000000000')).toBeUndefined();
    expect(normalizeOtaId('00000000000000000000000000000000')).toBeUndefined();
    // Only the two real spellings: anything else is an ID like any other.
    expect(normalizeOtaId('00000000-00000000-0000-000000000000')).toBe(
      '00000000-00000000-0000-000000000000',
    );
  });

  it('ignores values that are not strings', () => {
    expect(normalizeOtaId(42 as never)).toBeUndefined();
    expect(normalizeOtaId({ id: UPDATE } as never)).toBeUndefined();
  });

  it('drops an ID longer than a source map upload can carry, rather than cutting it', () => {
    const max = 'a'.repeat(OTA_ID_MAX_LENGTH);
    expect(normalizeOtaId(max)).toBe(max);
    expect(normalizeOtaId(max + 'a')).toBeUndefined();
  });
});

describe('Scout OTA ID', () => {
  let rec: Recorder;
  beforeEach(() => {
    rec = makeRecorder();
  });
  const errorSpan = () => rec.spans().find((x) => x.name === SPAN.ERROR);

  it('is absent when the app runs no OTA update (no change for existing apps)', async () => {
    const s = await makeScout();
    expect(s.commonAttributes()[ATTR.SCOUT_OTA_ID]).toBeUndefined();
    s.reportError(new Error('boom'));
    expect(errorSpan()?.attributes[ATTR.SCOUT_OTA_ID]).toBeUndefined();
  });

  it('from config, is on every span, errors included', async () => {
    const s = await makeScout({ otaId: UPDATE });
    expect(s.otaId).toBe(UPDATE);
    expect(s.commonAttributes()[ATTR.SCOUT_OTA_ID]).toBe(UPDATE);
    s.reportError(new Error('boom'));
    s.reportUncaught(new Error('fatal'));
    const errors = rec.spans().filter((x) => x.name === SPAN.ERROR);
    expect(errors).toHaveLength(2);
    for (const e of errors) expect(e.attributes[ATTR.SCOUT_OTA_ID]).toBe(UPDATE);
    s.logEvent('checkout');
    expect(
      rec.spans().find((x) => x.name === 'checkout')?.attributes[ATTR.SCOUT_OTA_ID],
    ).toBe(UPDATE);
  });

  it('set later (an OTA library that answers asynchronously) applies from then on', async () => {
    const s = await makeScout();
    s.reportError(new Error('before'));
    s.setOtaId(UPDATE);
    s.reportError(new Error('after'));
    const [before, after] = rec.spans().filter((x) => x.name === SPAN.ERROR);
    expect(before?.attributes[ATTR.SCOUT_OTA_ID]).toBeUndefined();
    expect(after?.attributes[ATTR.SCOUT_OTA_ID]).toBe(UPDATE);
  });

  it('is cleared by null, undefined, an empty string or the all-zero UUID', async () => {
    for (const none of [null, undefined, '', '00000000-0000-0000-0000-000000000000']) {
      const s = await makeScout({ otaId: UPDATE });
      s.setOtaId(none);
      expect(s.otaId).toBeUndefined();
      expect(s.commonAttributes()[ATTR.SCOUT_OTA_ID]).toBeUndefined();
    }
  });

  it('config values are normalized like setOtaId', async () => {
    expect((await makeScout({ otaId: `  ${UPDATE} ` })).otaId).toBe(UPDATE);
    expect((await makeScout({ otaId: '   ' })).otaId).toBeUndefined();
  });

  it('a runtime attribute with the same key cannot fake or erase it', async () => {
    const s = await makeScout({ otaId: UPDATE });
    s.setRuntimeAttribute(ATTR.SCOUT_OTA_ID, 'spoofed');
    expect(s.commonAttributes()[ATTR.SCOUT_OTA_ID]).toBe(UPDATE);
    const plain = await makeScout();
    plain.setRuntimeAttribute(ATTR.SCOUT_OTA_ID, 'spoofed');
    expect(plain.commonAttributes()[ATTR.SCOUT_OTA_ID]).toBeUndefined();
  });
});

// Scout.setOtaId before initialize() is held (src/native/index.ts holds it in a
// HeldOtaId and applies it to the core initialize() builds). An async OTA
// library may answer "no update" before initialize() runs: that must not
// erase config.otaId.
describe('a setOtaId held from before initialize()', () => {
  it('an ID wins over config.otaId', async () => {
    const held = new HeldOtaId();
    held.hold(` ${UPDATE} `);
    const s = await makeScout({ otaId: 'from-config' });
    held.applyTo(s);
    expect(s.otaId).toBe(UPDATE);
  });

  it('a clear leaves config.otaId in place', async () => {
    for (const value of [undefined, null, '', '00000000-0000-0000-0000-000000000000']) {
      const held = new HeldOtaId();
      held.hold(value);
      const s = await makeScout({ otaId: 'from-config' });
      held.applyTo(s);
      expect(s.otaId).toBe('from-config');
    }
  });

  it('nothing held changes nothing, and a held value applies once', async () => {
    const held = new HeldOtaId();
    const s = await makeScout({ otaId: 'from-config' });
    held.applyTo(s);
    expect(s.otaId).toBe('from-config');
    held.hold(UPDATE);
    held.applyTo(s);
    s.setOtaId('later');
    held.applyTo(s);
    expect(s.otaId).toBe('later');
  });
});

describe('OTA ID listeners', () => {
  it('hear each change, and stop after unsubscribing', async () => {
    const s = await makeScout();
    const heard: Array<string | undefined> = [];
    const off = s.onOtaIdChange((id) => heard.push(id));
    s.setOtaId(UPDATE);
    s.setOtaId(` ${UPDATE} `); // same ID: no change
    s.setOtaId(null);
    off();
    s.setOtaId('after');
    expect(heard).toEqual([UPDATE, undefined]);
  });

  it('a throwing listener does not break setOtaId', async () => {
    const s = await makeScout();
    s.onOtaIdChange(() => {
      throw new Error('boom');
    });
    expect(() => s.setOtaId(UPDATE)).not.toThrow();
    expect(s.otaId).toBe(UPDATE);
  });
});

describe('a runtime or session attribute named scout.ota.id', () => {
  it('is dropped with one debug message', async () => {
    const logs: unknown[][] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args);
    try {
      const s = await makeScout({ debug: true });
      s.setRuntimeAttribute(ATTR.SCOUT_OTA_ID, 'spoofed');
      s.commonAttributes();
      s.commonAttributes();
      const hits = logs.filter((l) => l.some((x) => String(x).includes('setOtaId')));
      expect(hits).toHaveLength(1);
    } finally {
      console.log = original;
    }
  });
});
