import { describe, expect, it } from 'vitest';
import {
  CAUSES_JSON_MAX_LEN,
  CAUSE_STACK_MAX_LEN,
  encodeCauses,
  truncateStack,
  type ErrorCause,
} from './truncate';

// A Hermes stack line on iOS carries the bundle's full path: ~200 characters.
const IOS_BUNDLE =
  '/Users/me/Library/Developer/CoreSimulator/Devices/AFC5531E-01C5-4F71-B440-C1815A723FCA/data/Containers/Data/Application/3C459DDE-0038-4E74-8EDA-C75551138A1C/Documents/bundle-store/0193c0de-0000-7000-8000-00000000a010/main.jsbundle';
const frame = (i: number) => `    at fn${i} (address at ${IOS_BUNDLE}:1:${1000 + i})`;
const stackOf = (message: string, frames: number) =>
  [message, ...Array.from({ length: frames }, (_, i) => frame(i))].join('\n');

describe('truncateStack', () => {
  it('returns a stack within the cap unchanged', () => {
    const s = stackOf('Error: x', 3);
    expect(truncateStack(s, s.length)).toBe(s);
    expect(truncateStack('', 10)).toBe('');
  });

  // The old slice(0, max) cut the last frame mid-line, so it could never be
  // symbolicated (its address was gone).
  it('cuts at the last whole line within the cap', () => {
    const s = stackOf('Error: x', 40);
    const out = truncateStack(s, 2000);
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(s.startsWith(out)).toBe(true);
    expect(s[out.length]).toBe('\n');
    const lines = out.split('\n');
    expect(lines[lines.length - 1]).toMatch(/:1:\d+\)$/);
  });

  it('cuts exactly at a line end that falls on the cap', () => {
    const s = 'a\nbb\nccc';
    expect(truncateStack(s, 4)).toBe('a\nbb');
    expect(truncateStack(s, 3)).toBe('a');
  });

  it('drops the carriage return of a CRLF line', () => {
    expect(truncateStack('a\r\nbb\r\nccc', 8)).toBe('a\r\nbb');
  });

  it('hard-cuts a single line longer than the cap', () => {
    const long = 'x'.repeat(50);
    expect(truncateStack(long, 10)).toBe('x'.repeat(10));
    // The first line alone overflows: nothing whole fits, keep what does.
    expect(truncateStack(`${long}\nshort`, 10)).toBe('x'.repeat(10));
  });

  it('never leaves half of a surrogate pair', () => {
    const s = `${'a'.repeat(9)}😀tail`; // 😀 is two UTF-16 units at 9 and 10
    const out = truncateStack(s, 10);
    expect(out).toBe('a'.repeat(9));
    expect(() => encodeURIComponent(out)).not.toThrow();
  });
});

describe('encodeCauses', () => {
  const parse = (json: string) => JSON.parse(json) as ErrorCause[];

  it('is byte-for-byte what it was for causes that fit', () => {
    const causes: ErrorCause[] = [
      {
        message: 'db down',
        type: 'Error',
        stack: stackOf('Error: db down', 3),
        source: 'source',
      },
      { message: 'timeout', type: 'AbortError', source: 'source' },
    ];
    const out = encodeCauses(causes);
    expect(out.json).toBe(JSON.stringify(causes));
    expect(out.truncated).toBe(false);
  });

  it('cuts each cause stack at whole lines within its cap', () => {
    const out = encodeCauses([
      { message: 'm', stack: stackOf('Error: m', 40), source: 'source' },
    ]);
    const [c] = parse(out.json);
    expect(c!.stack!.length).toBeLessThanOrEqual(CAUSE_STACK_MAX_LEN);
    expect(c!.stack!.split('\n').pop()).toMatch(/:1:\d+\)$/);
    expect(out.truncated).toBe(true);
  });

  // The old JSON.stringify(...).slice(0, 4000) cut the JSON itself, so the
  // whole cause list failed to parse and none was shown.
  it('stays valid JSON within the cap when several long causes overflow it', () => {
    const causes: ErrorCause[] = Array.from({ length: 5 }, (_, i) => ({
      message: `cause ${i}`,
      type: 'Error',
      stack: stackOf(`Error: cause ${i}`, 40),
      source: 'source',
    }));
    const out = encodeCauses(causes);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    const parsed = parse(out.json);
    expect(out.truncated).toBe(true);
    // The direct cause is kept, with its message line and at least one frame.
    expect(parsed[0]!.message).toBe('cause 0');
    expect(parsed[0]!.stack!.split('\n').length).toBeGreaterThan(1);
    // Every stack that survived ends on a whole frame.
    for (const c of parsed) {
      if (c.stack)
        expect(c.stack.split('\n').pop()).toMatch(/^Error: cause \d$|:1:\d+\)$/);
    }
  });

  it('trims deeper causes before the direct one', () => {
    const causes: ErrorCause[] = [0, 1].map((i) => ({
      message: `cause ${i}`,
      stack: stackOf(`Error: cause ${i}`, 6), // under the per-stack cap
      source: 'source',
    }));
    expect(causes[0]!.stack!.length).toBeLessThan(CAUSE_STACK_MAX_LEN);
    const full = JSON.stringify(causes).length;
    // A budget a few frames short: only the deeper cause should lose frames.
    const out = encodeCauses(causes, { maxLen: full - 300 });
    const [first, second] = parse(out.json);
    expect(first!.stack).toBe(causes[0]!.stack);
    expect(second!.stack!.split('\n').length).toBeLessThan(7);
  });

  it('drops whole causes from the end when their messages alone overflow', () => {
    const causes: ErrorCause[] = Array.from({ length: 5 }, (_, i) => ({
      message: `${i}:${'m'.repeat(1500)}`,
      source: 'source',
    }));
    const out = encodeCauses(causes);
    const parsed = parse(out.json);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(parsed.length).toBeGreaterThanOrEqual(1);
    expect(parsed.length).toBeLessThan(5);
    expect(parsed[0]!.message.startsWith('0:')).toBe(true);
  });

  it('shortens the direct cause message as a last resort', () => {
    const out = encodeCauses([{ message: 'm'.repeat(10_000), source: 'source' }]);
    const [c] = parse(out.json);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(c!.message.length).toBeGreaterThan(0);
    expect(out.truncated).toBe(true);
  });

  // JSON escaping makes the encoded text longer than the raw strings: quotes,
  // backslashes, newlines and control characters.
  it('measures the encoded JSON, escapes included', () => {
    const nasty = '"\\\n\t\u0001'.repeat(800);
    const out = encodeCauses([
      { message: nasty, stack: `${nasty}\n${nasty}`, source: 'source' },
    ]);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(() => parse(out.json)).not.toThrow();
  });

  it('keeps multi-byte text intact (no lone surrogates)', () => {
    const out = encodeCauses([{ message: '😀'.repeat(5000), source: 'source' }]);
    const [c] = parse(out.json);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(() => encodeURIComponent(c!.message)).not.toThrow();
  });

  it('leaves optional fields as they were (absent stays absent)', () => {
    const out = encodeCauses([{ message: 'only a message', source: 'source' }]);
    expect(parse(out.json)).toEqual([{ message: 'only a message', source: 'source' }]);
  });

  // --- From review: run time, the cap, and what survives ---

  it('stays within the cap whatever the type (an error name can be long)', () => {
    const out = encodeCauses([
      { message: 'm', type: 'T'.repeat(5000), stack: 'x', source: 'source' },
    ]);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(parse(out.json)[0]!.message).toBe('m');
  });

  it('is an empty list when even one bare cause cannot fit (a tiny cap)', () => {
    const out = encodeCauses([{ message: 'm', source: 'source' }], { maxLen: 10 });
    expect(out.json).toBe('[]');
    expect(out.truncated).toBe(true);
  });

  // Escapes take more room encoded than in memory; the message keeps as much
  // as fits, not an over-cut (or empty) remainder.
  it('keeps as much of an escape-heavy message as fits', () => {
    for (const message of [
      '"'.repeat(10_000),
      '\u0001'.repeat(10_000),
      '\ud800'.repeat(10_000),
    ]) {
      const out = encodeCauses([{ message, source: 'source' }]);
      expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
      // Encoded ~2-6 characters each: well over 500 of them fit.
      expect(parse(out.json)[0]!.message.length).toBeGreaterThan(500);
      expect(out.json.length).toBeGreaterThan(CAUSES_JSON_MAX_LEN - 10);
    }
  });

  // A deep cause with a huge message (an HTTP body, say) must not cost the
  // direct cause its frames: it is the deep cause that goes.
  it("keeps the direct cause's frames when a deeper cause alone overflows", () => {
    const direct = {
      message: 'direct',
      stack: stackOf('Error: direct', 5),
      source: 'source',
    };
    const out = encodeCauses([direct, { message: 'b'.repeat(3900), source: 'source' }]);
    const parsed = parse(out.json);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(parsed[0]!.stack).toBe(direct.stack);
    // The deep cause stays, its message cut to a quarter of the cap.
    expect(parsed).toHaveLength(2);
    expect(parsed[1]!.message.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN / 4);
  });

  it('stays fast on huge messages and many short lines', () => {
    const big = 'x'.repeat(100_000);
    const lines = Array.from({ length: 1000 }, (_, i) => `at a${i}`).join('\n');
    const causes: ErrorCause[] = Array.from({ length: 5 }, () => ({
      message: big,
      stack: `E\n${lines}`,
      source: 'source',
    }));
    const t0 = Date.now();
    const out = encodeCauses(causes);
    // Generous for busy CI runners; the slow path took seconds.
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    const oneChar = encodeCauses([
      {
        message: 'm',
        stack: Array.from({ length: 3000 }, () => 'a').join('\n'),
        source: 'source',
      },
    ]);
    expect(oneChar.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
  });

  // A long chain on a tight budget: the deeper causes give way, never the
  // direct cause's frames.
  it("never trades the direct cause's frames for deeper causes", () => {
    const causes: ErrorCause[] = Array.from({ length: 8 }, (_, i) => ({
      message: `${i}:${'m'.repeat(600)}`,
      stack: stackOf(`Error: ${i}`, 6),
      source: 'source',
    }));
    const parsed = parse(encodeCauses(causes).json);
    expect(parsed[0]!.stack).toBe(causes[0]!.stack);
    expect(parsed.length).toBeLessThan(8);
  });

  // A huge message on the direct cause (an HTTP body, say) must not cost it
  // its frames: on overflow, messages give way first.
  it("keeps the direct cause's frames when its own message is huge", () => {
    const direct = {
      message: 'h'.repeat(3900),
      stack: stackOf('Error: direct', 5),
      source: 'source',
    };
    const out = encodeCauses([direct, { message: 'deep', source: 'source' }]);
    const [first] = parse(out.json);
    expect(out.json.length).toBeLessThanOrEqual(CAUSES_JSON_MAX_LEN);
    expect(first!.stack).toBe(direct.stack);
    expect(first!.message.length).toBeGreaterThan(500);
    expect(out.truncated).toBe(true);
  });

  // CRLF stacks are measured exactly even when every frame is kept.
  it('measures CRLF stacks exactly', () => {
    const crlf = [
      'Error: x',
      ...Array.from({ length: 5 }, (_, i) => `    at f${i} (a.js:1:${i})`),
    ].join('\r\n');
    for (let maxLen = 60; maxLen < 400; maxLen += 7) {
      const out = encodeCauses(
        [
          { message: 'x', stack: crlf, source: 'source' },
          { message: 'y'.repeat(300), source: 'source' },
        ],
        { maxLen },
      );
      expect(out.json.length).toBeLessThanOrEqual(maxLen);
      const [c] = parse(out.json);
      if (c?.stack) expect(c.stack.endsWith('\r')).toBe(false);
    }
  });
});
