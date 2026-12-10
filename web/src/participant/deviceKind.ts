// Is this a desktop / laptop computer? Used by desktop-only studies (Protocol.requirements.desktopOnly)
// on the landing page, before consent. Several signals are combined, because each one alone is wrong
// somewhere: touch-screen laptops report touch points, iPadOS reports a Mac user agent, a phone can
// ask for the "desktop site", and a desktop window can be narrow.
export interface InputCapabilities {
  /** Some pointer that is precise and can hover: a mouse or trackpad is attached. */
  finePointer: boolean;
  maxTouchPoints: number;
  /** The user agent says phone or tablet. */
  uaMobile: boolean;
}

export interface DeviceSignals extends InputCapabilities {
  userAgent: string;
  /** The primary pointer is a mouse / trackpad (false on a phone even with a mouse paired). */
  primaryFine: boolean;
  screenW: number;
  screenH: number;
  viewportW: number;
  /** `matchMedia` works in this browser (without it the pointer signals mean nothing). */
  mediaQueries: boolean;
}

const PHONE_UA = /iPhone|iPod|Windows Phone|IEMobile|BlackBerry|Opera Mini|webOS/i;
const TABLET_UA = /iPad|Tablet|PlayBook|Silk|Kindle|Nexus (7|9|10)/i;

export function readSignals(): DeviceSignals {
  const mq = (q: string) => {
    try {
      return typeof window.matchMedia === 'function' && window.matchMedia(q).matches;
    } catch {
      return false;
    }
  };
  const ua = navigator.userAgent || '';
  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  const maxTouchPoints = Number(navigator.maxTouchPoints) || 0;
  // iPadOS Safari calls itself a Mac; a real Mac has no touch points.
  const iPadAsMac = /Macintosh/i.test(ua) && maxTouchPoints > 1;
  return {
    userAgent: ua,
    finePointer: mq('(any-hover: hover) and (any-pointer: fine)'),
    primaryFine: mq('(hover: hover) and (pointer: fine)'),
    maxTouchPoints,
    uaMobile: Boolean(uaData?.mobile) || PHONE_UA.test(ua) || TABLET_UA.test(ua) || /Android/i.test(ua) || /\bMobi/i.test(ua) || iPadAsMac,
    screenW: window.screen?.width || 0,
    screenH: window.screen?.height || 0,
    viewportW: window.innerWidth || 0,
    mediaQueries: typeof window.matchMedia === 'function' && mq('all'),
  };
}

/**
 * Desktop or laptop with a mouse / trackpad?
 * - A phone or tablet user agent (incl. iPadOS posing as a Mac) is never a desktop, whatever is paired with it.
 * - Otherwise a mouse or trackpad must be present. A touch-screen laptop passes: it has one, even
 *   when touch is its primary pointer.
 * - A phone-sized screen (not window: a narrow desktop window is fine) fails even with a desktop
 *   user agent ("request desktop site").
 * - A browser that cannot answer media queries gets the benefit of the doubt.
 */
export function isDesktopLike(s: DeviceSignals = readSignals()): boolean {
  if (s.uaMobile) return false;
  const longSide = Math.max(s.screenW, s.screenH);
  if (longSide > 0 && longSide < 700 && s.viewportW < 700) return false;
  if (!s.mediaQueries) return true;
  return s.finePointer || s.primaryFine;
}

export function inputCapabilities(s: DeviceSignals = readSignals()): InputCapabilities {
  return { finePointer: s.finePointer || s.primaryFine, maxTouchPoints: s.maxTouchPoints, uaMobile: s.uaMobile };
}
