import type {
  Attributes,
  BeforeSendCallback,
  BeforeSendEvent,
  EventType,
  SeverityText,
} from './types';

let filtering = false;
export function applyBeforeSend(
  cb: BeforeSendCallback | undefined,
  type: EventType,
  name: string,
  attributes: Attributes,
  opts?: {
    severity?: SeverityText;
    message?: string;
  },
): {
  attributes: Attributes;
  severity?: SeverityText;
  message?: string;
} | null {
  if (!cb) {
    return { attributes, ...opts };
  }
  // A filter that sends to Scout (a log through a helper, say) would filter
  // that item too, and recurse until the stack overflows. JS is single
  // threaded, so anything filtered while a filter runs came from inside it:
  // drop it.
  if (filtering) return null;
  const event: BeforeSendEvent = {
    type,
    name,
    ...(opts?.severity ? { severity: opts.severity } : {}),
    ...(opts?.message ? { message: opts.message } : {}),
    ...attributes,
  };
  let result: BeforeSendEvent | null;
  filtering = true;
  try {
    result = cb(event);
  } catch {
    return { attributes, ...opts };
  } finally {
    filtering = false;
  }
  if (!result) return null;
  const { type: _t, name: _n, severity, message, ...rest } = result;
  return {
    attributes: rest as Attributes,
    severity: (severity as SeverityText | undefined) ?? opts?.severity,
    message: (message as string | undefined) ?? opts?.message,
  };
}
