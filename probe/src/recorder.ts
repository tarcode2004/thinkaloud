// rrweb DOM recording, started only when the host config says recordScreen=true.
import { record } from '@rrweb/record';
import { post, state } from './bridge.ts';
import { isSensitiveField } from './describe.ts';

let stopFn: (() => void) | undefined;
let buf: unknown[] = [];
let timer: ReturnType<typeof setInterval> | undefined;

export function flushRrweb() {
  if (!buf.length) return;
  const events = buf;
  buf = [];
  post({ type: 'rrweb', events });
}

// `hidden` is not in rrweb's option type but is looked up by input type at runtime.
const ALL_INPUT_TYPES = {
  color: true, date: true, 'datetime-local': true, email: true, month: true, number: true, range: true, search: true,
  tel: true, text: true, time: true, url: true, week: true, textarea: true, select: true, password: true, hidden: true,
} as Record<string, boolean>;

function isSensitiveInput(el: HTMLElement): boolean {
  try {
    const type = ((el as HTMLInputElement).type || '').toLowerCase();
    return type === 'password' || type === 'hidden' || el.hasAttribute('data-rr-is-password') || isSensitiveField(el);
  } catch {
    return true; // when in doubt, mask
  }
}

export function startRecording(maskAllInputs: boolean) {
  if (stopFn) return;
  const maskAll = maskAllInputs !== false;
  try {
    stopFn =
      record({
        emit(event) {
          if (!state.paused) buf.push(event);
          if (buf.length > 2000) flushRrweb();
        },
        // Every field type goes through maskInputFn (rrweb only consults it for listed types), so that
        // with "mask all inputs" off, card numbers, one-time codes and hidden fields (CSRF tokens)
        // are still masked; with it on, everything is.
        maskAllInputs: false,
        maskInputOptions: ALL_INPUT_TYPES,
        maskInputFn: (text, el) => (maskAll || isSensitiveInput(el) ? '*'.repeat(text.length) : text),
        blockClass: 'rr-block',
        maskTextClass: 'rr-mask',
        inlineStylesheet: true,
        recordCanvas: false,
        collectFonts: false,
        checkoutEveryNms: 2 * 60 * 1000,
        sampling: { mousemove: 50, scroll: 150, media: 800, input: 'last' },
        slimDOMOptions: { script: true, comment: true, headFavicon: true, headMetaSocial: true, headMetaRobots: true, headMetaVerification: true },
      }) || undefined;
    timer = setInterval(flushRrweb, 2000);
  } catch {
    stopFn = undefined;
  }
}

export function resnapshot() {
  try {
    if (stopFn) record.takeFullSnapshot(true);
  } catch {
    /* ignore */
  }
}

export function stopRecording() {
  try {
    stopFn?.();
  } catch {
    /* ignore */
  }
  stopFn = undefined;
  if (timer) clearInterval(timer);
  timer = undefined;
  flushRrweb();
}
