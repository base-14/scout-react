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

/** `stack` without its last line; undefined once only the first line is left. */
function dropLastLine(stack: string): string | undefined {
  const lineEnd = stack.lastIndexOf('\n');
  return lineEnd <= 0 ? undefined : stack.slice(0, lineEnd).replace(/\r$/, '');
}

/**
 * `error.causes_json` for `causes`, always valid JSON of at most `maxLen`
 * characters (escapes included). Each cause's stack is first cut at whole
 * lines to `CAUSE_STACK_MAX_LEN`. Over the cap, the chain is shortened from the
 * deepest cause up, as the direct cause matters most: frames from the end of
 * each stack, deepest cause first, down to its first line; then whole causes
 * from the end; then the direct cause's own stack line; and, last, its
 * message. Causes that fit come out exactly as `JSON.stringify(causes)`.
 * `truncated` says whether anything was cut.
 */
export function encodeCauses(
  causes: ErrorCause[],
  opts: { maxLen?: number; stackMaxLen?: number } = {},
): { json: string; truncated: boolean } {
  const maxLen = opts.maxLen ?? CAUSES_JSON_MAX_LEN;
  const stackMaxLen = opts.stackMaxLen ?? CAUSE_STACK_MAX_LEN;
  let truncated = false;
  const list: ErrorCause[] = causes.map((c) => {
    if (c.stack === undefined || c.stack.length <= stackMaxLen) return { ...c };
    truncated = true;
    return { ...c, stack: truncateStack(c.stack, stackMaxLen) };
  });
  const encode = () => JSON.stringify(list);
  let json = encode();
  if (json.length <= maxLen) return { json, truncated };
  truncated = true;

  // Frames from the end of each stack, deepest cause first, down to the
  // stack's first line (the error's own "Type: message" line).
  for (let i = list.length - 1; i >= 0 && json.length > maxLen; i--) {
    const cause = list[i]!;
    while (json.length > maxLen && cause.stack !== undefined) {
      const shorter = dropLastLine(cause.stack);
      if (shorter === undefined) break;
      cause.stack = shorter;
      json = encode();
    }
  }
  // Whole causes from the end, keeping the direct one.
  while (json.length > maxLen && list.length > 1) {
    list.pop();
    json = encode();
  }
  // The direct cause's remaining stack line, then its message.
  const direct = list[0];
  if (json.length > maxLen && direct?.stack !== undefined) {
    delete direct.stack;
    json = encode();
  }
  if (json.length > maxLen && direct) {
    // Escaping can make the message longer in JSON than in memory, so cut
    // by the overflow and repeat until it fits.
    while (json.length > maxLen && direct.message.length > 0) {
      direct.message = cutChars(
        direct.message,
        Math.max(0, direct.message.length - (json.length - maxLen)),
      );
      json = encode();
    }
  }
  return { json, truncated };
}
