// Hidden observation checklist (Protocol.observations): limits, pattern checks and step scoping
// shared by the server schema, the participant runner, the protocol editor and analytics.
import type { ID, ObservationItem, ObservationRule, Step } from './types.ts';

export const MAX_OBSERVATIONS = 40;
export const MAX_OBSERVATION_RULES = 12;
/** Longest regular expression accepted in url_matches / said_matches rules of an observation. */
export const OBSERVATION_PATTERN_MAX = 200;
/** said_matches is only ever run on this many characters of one utterance. */
export const SAID_TEXT_MAX = 2000;
/** Default dwell for hover_matches (also the probe's dwell threshold for `app.hover`). */
export const HOVER_DEFAULT_MS = 400;
export const HOVER_MAX_MS = 60_000;

/** A quantified group that itself contains a quantifier — `(a+)+`, `(.*)*`, `(\w+\s?){2,}` — can take exponential time. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/;

/** Why a said_matches / url_matches pattern is not usable (null = fine). Patterns run case-insensitively. */
export function observationPatternProblem(pattern: string): string | null {
  if (!pattern.trim()) return 'Enter a pattern';
  if (pattern.length > OBSERVATION_PATTERN_MAX) return `Keep the pattern under ${OBSERVATION_PATTERN_MAX} characters`;
  try {
    new RegExp(pattern, 'i');
  } catch {
    return 'This is not a valid regular expression';
  }
  if (NESTED_QUANTIFIER.test(pattern)) return 'Repeating a group that already repeats (like (a+)+) can freeze the page — simplify the pattern';
  return null;
}

/**
 * The part of `text` (one participant utterance) that `pattern` matches, case-insensitively — or null.
 * Only the first SAID_TEXT_MAX characters are looked at; an unusable pattern never matches.
 */
export function saidMatch(pattern: string, text: string): string | null {
  if (observationPatternProblem(pattern)) return null;
  try {
    const m = new RegExp(pattern, 'i').exec(text.slice(0, SAID_TEXT_MAX));
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

/** Is the tested app on screen during this step (tasks; instructions / interviews with showApp)? */
export function stepShowsApp(step: Step): boolean {
  return step.type === 'task' || ((step.type === 'instruction' || step.type === 'interview') && Boolean(step.showApp));
}

/** The steps an observation item is watched in: its own list, or every step that shows the app. */
export function observationStepIds(item: Pick<ObservationItem, 'steps'>, steps: Step[]): ID[] {
  const own = (item.steps ?? []).filter(Boolean);
  if (own.length) return steps.filter((s) => own.includes(s.id)).map((s) => s.id);
  return steps.filter(stepShowsApp).map((s) => s.id);
}

/** CSS selectors the probe should tag click / hover events with for these items (see HostToProbe 'watch'). */
export function observationWatchList(items: ObservationItem[] | undefined): { selector: string; hoverMs?: number }[] {
  const out = new Map<string, { selector: string; hoverMs?: number }>();
  for (const it of items ?? []) {
    for (const r of it.rules ?? []) {
      if (r.type === 'click_matches' && r.selector?.trim()) {
        const selector = r.selector.trim();
        if (!out.has(`c ${selector}`)) out.set(`c ${selector}`, { selector });
      } else if (r.type === 'hover_matches' && r.selector?.trim()) {
        const selector = r.selector.trim();
        const hoverMs = hoverMs_(r);
        out.set(`h${hoverMs} ${selector}`, { selector, hoverMs });
      }
    }
  }
  return [...out.values()].slice(0, 80);
}

const hoverMs_ = (r: Extract<ObservationRule, { type: 'hover_matches' }>) =>
  Math.max(100, Math.min(HOVER_MAX_MS, Math.round(Number(r.minMs) > 0 ? Number(r.minMs) : HOVER_DEFAULT_MS)));

/** Dwell a hover rule asks for (default HOVER_DEFAULT_MS, clamped). */
export const hoverRuleMs = hoverMs_;
