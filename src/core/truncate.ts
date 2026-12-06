/**
 * Caps for the stack text an error carries. A cut used to land at an exact
 * character count: the last frame was left half a line (no address, so it
 * could not be symbolicated), and `error.causes_json` was cut mid-JSON, so the
 * whole cause list failed to parse and none was shown. On iOS each Hermes
 * frame carries the bundle's full path (100–200 characters), so the caps are
 * reached after a dozen frames. Cuts now land on whole lines, and the causes
 * are always valid JSON within the cap.
 */

/** `error.stack_trace`. */
export const ERROR_STACK_MAX_LEN = 8000;
/** Each cause's `stack` in `error.causes_json`. */
export const CAUSE_STACK_MAX_LEN = 2000;
/** The whole `error.causes_json`. */
export const CAUSES_JSON_MAX_LEN = 4000;
/** `error.handling_stack`. */
export const HANDLING_STACK_MAX_LEN = 2000;

/** One link of an error's `cause` chain, as `error.causes_json` holds it. */
export interface ErrorCause {
  message: string;
  type?: string;
  stack?: string;
  source?: string;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** `s` cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function cutChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  if (out.length > 0 && isHighSurrogate(out.charCodeAt(out.length - 1)))
    out = out.slice(0, -1);
  return out;
}

/**
 * `stack` cut to at most `max` characters at the end of its last whole line
 * (a CRLF line keeps no trailing `\r`). Unchanged when it fits. A first line
 * longer than `max` has no whole line to keep, so it is cut there instead.
 */
export function truncateStack(stack: string, max: number): string {
  if (stack.length <= max) return stack;
  const lineEnd = stack.lastIndexOf('\n', max);
  if (lineEnd <= 0) return cutChars(stack, max);
  return stack.slice(0, lineEnd).replace(/\r$/, '');
}

/** A cause's `type` (the error's name): longer is cut, it can't be a real name. */
export const CAUSE_TYPE_MAX_LEN = 200;

/** Length of `s` once JSON-encoded, without the quotes. */
const encodedLen = (s: string) => JSON.stringify(s).length - 2;

/** A cause with its stack split into the first line and the frame lines after it. */
interface SplitCause {
  cause: ErrorCause;
  head?: string;
  frames: Array<{ text: string; cost: number }>;
}

/**
 * `error.causes_json` for `causes`: valid JSON of at most `maxLen` characters
 * (escapes included; `[]` when not even one bare cause fits, for a tiny
 * `maxLen`, which must be at least 2, the length of `[]`). Causes that fit come out exactly as `JSON.stringify(causes)`.
 *
 * Each field is first held to what could ever fit: a cause's stack is cut at
 * whole lines to `stackMaxLen`, its type to `CAUSE_TYPE_MAX_LEN`, its message
 * to `maxLen`. Over the cap, the direct cause matters most (its frames are
 * what symbolication needs): it keeps as many frames as fit; then as many
 * deeper causes as fit with their stack cut to its first line, dropping the
 * rest from the end; then the room left goes to their frames, shallowest
 * cause first. When even the direct cause's first stack line doesn't fit,
 * its stack goes and its message is cut to the longest that fits. Encoded
 * line lengths are measured once, so this costs a few encodings, not one per
 * frame.
 * `truncated` says whether anything was cut.
 */
export function encodeCauses(
  causes: ErrorCause[],
  opts: { maxLen?: number; stackMaxLen?: number } = {},
): { json: string; truncated: boolean } {
  const maxLen = opts.maxLen ?? CAUSES_JSON_MAX_LEN;
  const stackMaxLen = opts.stackMaxLen ?? CAUSE_STACK_MAX_LEN;
  let truncated = false;
  const capped: ErrorCause[] = causes.map((c) => {
    const out = { ...c };
    if (out.message.length > maxLen) {
      out.message = cutChars(out.message, maxLen);
      truncated = true;
    }
    if (out.type !== undefined && out.type.length > CAUSE_TYPE_MAX_LEN) {
      out.type = cutChars(out.type, CAUSE_TYPE_MAX_LEN);
      truncated = true;
    }
    if (out.stack !== undefined && out.stack.length > stackMaxLen) {
      out.stack = truncateStack(out.stack, stackMaxLen);
      truncated = true;
    }
    return out;
  });
  const whole = JSON.stringify(capped);
  if (whole.length <= maxLen) return { json: whole, truncated };

  const split: SplitCause[] = capped.map((cause) => {
    if (cause.stack === undefined) return { cause, frames: [] };
    const [head = '', ...rest] = cause.stack.split('\n');
    return {
      cause,
      head,
      frames: rest.map((text) => ({ text, cost: encodedLen(`\n${text}`) })),
    };
  });
  const withFrames = (sc: SplitCause, keep: number): ErrorCause => {
    if (sc.head === undefined) return sc.cause;
    const stack = [sc.head, ...sc.frames.slice(0, keep).map((f) => f.text)].join('\n');
    return {
      ...sc.cause,
      stack: keep < sc.frames.length ? stack.replace(/\r$/, '') : stack,
    };
  };
  const minLen = split.map((sc) => JSON.stringify(withFrames(sc, 0)).length);

  // The direct cause first, with as many frames as fit; then as many deeper
  // causes as fit in their short form (stack cut to its first line); then
  // their frames, shallowest cause first.
  let room = maxLen - 2 - minLen[0]!;
  if (room >= 0) {
    const fill = (sc: SplitCause): number => {
      let keep = 0;
      for (const f of sc.frames) {
        if (f.cost > room) break;
        room -= f.cost;
        keep++;
      }
      return keep;
    };
    const keeps = [fill(split[0]!)];
    for (let i = 1; i < split.length && 1 + minLen[i]! <= room; i++) {
      room -= 1 + minLen[i]!;
      keeps.push(0);
    }
    for (let i = 1; i < keeps.length; i++) keeps[i] = fill(split[i]!);
    const json = JSON.stringify(keeps.map((keep, i) => withFrames(split[i]!, keep)));
    if (json.length <= maxLen) return { json, truncated: true };
  }

  // Not even the direct cause's first stack line fits: drop the stack and
  // keep the longest message that does (binary search: escapes make the
  // encoded length grow unevenly).
  const direct: ErrorCause = { ...capped[0]! };
  delete direct.stack;
  const encodeWith = (message: string) => JSON.stringify([{ ...direct, message }]);
  if (encodeWith('').length > maxLen) return { json: '[]', truncated: true };
  let lo = 0;
  let hi = direct.message.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodeWith(cutChars(direct.message, mid)).length <= maxLen) lo = mid;
    else hi = mid - 1;
  }
  return { json: encodeWith(cutChars(direct.message, lo)), truncated: true };
}
