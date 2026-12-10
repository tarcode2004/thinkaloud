// Hidden observation checklist (Protocol.observations), evaluated silently next to the session.
// Nothing here ever reaches the moderator model or the participant, and a match never changes the
// session: the only effect is one `observation` event (data.kind 'checklist') per (item, step).
import {
  hoverRuleMs,
  saidMatch,
  type ElementDescriptor,
  type ObservationHitData,
  type ObservationItem,
  type ObservationRule,
} from '@thinkaloud/shared';
import { clickRuleMatches, selectorMatches, textMatches, urlMatches } from './rules.ts';

/** Where the session is right now, as far as observations care. */
export interface ObservationContext {
  /** Current step id (null during the intro / closing: nothing is observed there). */
  stepId: string | null;
  /** The tested app is on screen. */
  appVisible: boolean;
  /** The step is a task whose outcome is already recorded (post-task questions). */
  taskEnded: boolean;
  /** A hint (task.assist) or a moderator probe already happened in this step. */
  prompted: boolean;
  phase?: string;
  /** Session clock, ms. */
  t: number;
}

const clip = (s: string, max = 160) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

/** Rules that need the app on screen (everything except what the participant says). */
const isAppRule = (r: ObservationRule) => r.type !== 'said_matches';

/**
 * Does the probe say the element is (inside) `selector`? Newer probes tag click / hover events with
 * the watched selectors they match (`data.watch`, real CSS matching incl. ancestors). Without the tag
 * (older probe, or an event from before the watch list arrived) fall back to comparing the
 * selector with the reported element descriptor, like task success rules do.
 */
function selectorHit(selector: string, data: Record<string, unknown>, el: ElementDescriptor): boolean {
  const watch = data.watch;
  if (Array.isArray(watch)) return watch.includes(selector.trim());
  return selectorMatches(selector, el);
}

const elText = (el: ElementDescriptor) => el.text || el.ariaLabel;

/** What an app event matched for `rule` (a short description), or null. */
export function matchAppEvent(rule: ObservationRule, kind: string, data: Record<string, unknown>): string | null {
  const el = data.el as ElementDescriptor | undefined;
  switch (rule.type) {
    case 'click_matches': {
      if (kind !== 'app.click' || !el || (!rule.selector && !rule.text)) return null;
      // Text alone / an untagged event: exactly the task-rule matcher.
      const ok = rule.selector && Array.isArray(data.watch) ? selectorHit(rule.selector, data, el) && (!rule.text || textMatches(rule.text, elText(el))) : clickRuleMatches(rule, el);
      return ok ? clip(elText(el) || rule.selector || el.selector || el.tag) : null;
    }
    case 'hover_matches': {
      if (kind !== 'app.hover' || !el || (!rule.selector && !rule.text)) return null;
      if (Number(data.dwellMs ?? 0) < hoverRuleMs(rule)) return null;
      if (rule.selector && !selectorHit(rule.selector, data, el)) return null;
      if (rule.text && !textMatches(rule.text, elText(el))) return null;
      return clip(elText(el) || rule.selector || el.selector || el.tag);
    }
    case 'url_matches': {
      if (kind !== 'app.navigate') return null;
      const path = String(data.path ?? '');
      return path && urlMatches(rule.pattern, path) ? clip(path) : null;
    }
    case 'custom_event':
      return kind === 'app.custom' && String(data.name ?? '') === rule.name ? clip(rule.name) : null;
    default:
      return null;
  }
}

export class ObservationTracker {
  private items: ObservationItem[];
  /** `${itemId}::${stepId}` already logged (this page, or before a reload). */
  private logged = new Set<string>();

  constructor(
    items: ObservationItem[] | undefined,
    private ctx: () => ObservationContext,
    private log: (hit: ObservationHitData) => void,
    already: { id: string; stepId: string }[] = [],
  ) {
    this.items = (items ?? []).filter((it) => it && typeof it.id === 'string' && Array.isArray(it.rules) && it.rules.length);
    for (const a of already) this.logged.add(`${a.id}::${a.stepId}`);
  }

  get active() {
    return this.items.length > 0;
  }

  /** Items still open in the current step, with the rules that can fire right now. */
  private open(c: ObservationContext, want: (r: ObservationRule) => boolean): { item: ObservationItem; rules: ObservationRule[] }[] {
    if (!c.stepId) return [];
    const out: { item: ObservationItem; rules: ObservationRule[] }[] = [];
    for (const item of this.items) {
      if (this.logged.has(`${item.id}::${c.stepId}`)) continue;
      // Listed steps: the whole step until its task ends. No list: whenever the app is on screen.
      const inScope = item.steps?.length ? item.steps.includes(c.stepId) && !c.taskEnded : c.appVisible;
      if (!inScope) continue;
      const rules = item.rules.filter((r) => want(r) && (!isAppRule(r) || c.appVisible));
      if (rules.length) out.push({ item, rules });
    }
    return out;
  }

  private hit(item: ObservationItem, rule: ObservationRule, detail: string, c: ObservationContext) {
    if (!c.stepId) return;
    const key = `${item.id}::${c.stepId}`;
    if (this.logged.has(key)) return;
    this.logged.add(key);
    try {
      this.log({ kind: 'checklist', id: item.id, label: clip(item.label, 200), stepId: c.stepId, rule: rule.type, t: Math.round(c.t), detail: clip(detail), afterAssist: c.prompted, ...(c.phase ? { phase: c.phase } : {}) });
    } catch {
      /* logging must never disturb the session */
    }
  }

  /** A probe event (click, hover, navigation, custom event). */
  onAppEvent(kind: string, data: Record<string, unknown>, t?: number) {
    if (!this.items.length || (kind !== 'app.click' && kind !== 'app.hover' && kind !== 'app.navigate' && kind !== 'app.custom')) return;
    const c = t == null ? this.ctx() : { ...this.ctx(), t };
    for (const { item, rules } of this.open(c, isAppRule)) {
      for (const r of rules) {
        let detail: string | null = null;
        try {
          detail = matchAppEvent(r, kind, data);
        } catch {
          detail = null;
        }
        if (detail != null) {
          this.hit(item, r, detail, c);
          break;
        }
      }
    }
  }

  /** Something the participant said (a final transcript, not noise) or typed. */
  onSaid(text: string) {
    if (!this.items.length || !text) return;
    const c = this.ctx();
    for (const { item, rules } of this.open(c, (r) => r.type === 'said_matches')) {
      for (const r of rules) {
        const m = r.type === 'said_matches' ? saidMatch(r.pattern, text) : null;
        if (m != null) {
          this.hit(item, r, m || text, c);
          break;
        }
      }
    }
  }

  /** element_visible / text_visible rules that are still open: the runner polls the app for them. */
  pendingDomRules(): { item: ObservationItem; rule: Extract<ObservationRule, { type: 'element_visible' | 'text_visible' }>; stepId: string }[] {
    if (!this.items.length) return [];
    const c = this.ctx();
    const out: ReturnType<ObservationTracker['pendingDomRules']> = [];
    for (const { item, rules } of this.open(c, (r) => r.type === 'element_visible' || r.type === 'text_visible'))
      for (const rule of rules) if (rule.type === 'element_visible' || rule.type === 'text_visible') out.push({ item, rule, stepId: c.stepId! });
    return out;
  }

  /** A polled DOM rule matched (ignored when the step changed or the app went away meanwhile). */
  domMatched(item: ObservationItem, rule: ObservationRule, stepId: string) {
    const c = this.ctx();
    if (c.stepId !== stepId || !c.appVisible) return;
    if (!this.open(c, (r) => r === rule).some((o) => o.item === item)) return;
    this.hit(item, rule, rule.type === 'element_visible' ? rule.selector : rule.type === 'text_visible' ? rule.text : '', c);
  }
}
