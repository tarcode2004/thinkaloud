// Observation checklist results (Protocol.observations): per session, which items were observed, in
// which step, when, and whether that was before any hint ("organic"); per study, "k of n" per variant.
// Pure functions over events — the callers load the rows.
import { observationStepIds, type ObservationItem, type SessionEvent, type Step } from '@thinkaloud/shared';

export interface ObservationHit {
  stepId: string;
  stepTitle: string;
  /** ms since session start. */
  t: number;
  /** Type of the rule that matched (click_matches, hover_matches, said_matches, …). */
  rule: string;
  detail: string;
  /** A hint or moderator probe had already happened in that step. */
  afterAssist: boolean;
}

export interface SessionObservation {
  id: string;
  label: string;
  description?: string;
  /** Steps of this session the item was watched in. */
  stepIds: string[];
  /** The session got to at least one of those steps (the denominator of "k of n"). */
  reached: boolean;
  observed: boolean;
  /** Observed at least once before any hint / probe in that step. */
  organic: boolean;
  /** One per step, earliest first (repeats of the same item in the same step are dropped). */
  hits: ObservationHit[];
}

/** Event kinds this module needs (see loadObservationEvents). */
export const OBSERVATION_EVENT_KINDS = ['observation', 'step.enter', 'task.assist', 'moderator.probe'] as const;

const isChecklist = (e: SessionEvent) => e.kind === 'observation' && e.data?.kind === 'checklist' && typeof e.data.id === 'string';

export function sessionObservations(items: ObservationItem[] | undefined, steps: Step[], events: SessionEvent[]): SessionObservation[] {
  const titles = new Map(steps.map((s) => [s.id, s.title]));
  const entered = new Set<string>();
  /** Per step: times of hints / probes. */
  const prompts = new Map<string, number[]>();
  const hits = new Map<string, Map<string, ObservationHit>>();
  const labels = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'step.enter' && e.stepId) entered.add(e.stepId);
    else if ((e.kind === 'task.assist' || e.kind === 'moderator.probe') && e.stepId) {
      const arr = prompts.get(e.stepId) ?? [];
      arr.push(e.t);
      prompts.set(e.stepId, arr);
    }
  }
  for (const e of events) {
    if (!isChecklist(e)) continue;
    const id = String(e.data.id);
    const stepId = typeof e.data.stepId === 'string' && e.data.stepId ? e.data.stepId : (e.stepId ?? '');
    if (!stepId) continue;
    const t = Number.isFinite(Number(e.data.t)) ? Number(e.data.t) : e.t;
    if (typeof e.data.label === 'string' && !labels.has(id)) labels.set(id, e.data.label);
    const byStep = hits.get(id) ?? new Map<string, ObservationHit>();
    hits.set(id, byStep);
    const prev = byStep.get(stepId);
    if (prev && prev.t <= t) continue; // a duplicate (e.g. logged again after a reload): the first one counts
    byStep.set(stepId, {
      stepId,
      stepTitle: titles.get(stepId) ?? stepId,
      t,
      rule: String(e.data.rule ?? ''),
      detail: String(e.data.detail ?? '').slice(0, 200),
      // The client's flag, or — after a reload, when the client no longer knows — an earlier hint in the event log.
      afterAssist: e.data.afterAssist === true || (prompts.get(stepId) ?? []).some((pt) => pt <= t),
    });
  }

  const known = new Set((items ?? []).map((i) => i.id));
  // Hits for items the session's protocol snapshot does not list (legacy rows without a snapshot) still show up.
  const all: ObservationItem[] = [...(items ?? []), ...[...hits.keys()].filter((id) => !known.has(id)).map((id) => ({ id, label: labels.get(id) ?? id, rules: [] }))];
  return all.map((it) => {
    const stepIds = observationStepIds(it, steps);
    const list = [...(hits.get(it.id)?.values() ?? [])].sort((a, b) => a.t - b.t);
    return {
      id: it.id,
      label: it.label,
      ...(it.description ? { description: it.description } : {}),
      stepIds,
      reached: list.length > 0 || stepIds.some((id) => entered.has(id)),
      observed: list.length > 0,
      organic: list.some((h) => !h.afterAssist),
      hits: list,
    };
  });
}

export interface ObservationCount {
  /** Sessions that reached a step the item is watched in. */
  n: number;
  observed: number;
  /** Of those, observed before any hint. */
  organic: number;
}

export interface ObservationSummary extends ObservationCount {
  id: string;
  label: string;
  description?: string;
  variants: ({ variantId: string; name: string } & ObservationCount)[];
}

/** Study-level counts. `order`: items of the current protocols first (their labels win), then any seen only in sessions. */
export function summarizeObservations(
  sessions: { variantId: string; observations: SessionObservation[] }[],
  variants: { id: string; name: string }[],
  order: Pick<ObservationItem, 'id' | 'label' | 'description'>[] = [],
): ObservationSummary[] {
  const meta = new Map<string, { label: string; description?: string }>();
  for (const it of order) if (!meta.has(it.id)) meta.set(it.id, { label: it.label, description: it.description });
  for (const s of sessions) for (const o of s.observations) if (!meta.has(o.id)) meta.set(o.id, { label: o.label, description: o.description });
  const zero = (): ObservationCount => ({ n: 0, observed: 0, organic: 0 });
  return [...meta.entries()].map(([id, m]) => {
    const total = zero();
    const per = new Map(variants.map((v) => [v.id, zero()]));
    for (const s of sessions) {
      const o = s.observations.find((x) => x.id === id);
      if (!o || !o.reached) continue;
      const c = per.get(s.variantId) ?? zero();
      per.set(s.variantId, c);
      for (const x of [c, total]) {
        x.n++;
        if (o.observed) x.observed++;
        if (o.organic) x.organic++;
      }
    }
    return {
      id,
      label: m.label,
      ...(m.description ? { description: m.description } : {}),
      ...total,
      variants: variants.map((v) => ({ variantId: v.id, name: v.name, ...(per.get(v.id) ?? zero()) })),
    };
  });
}

/** Export columns for one session: `obs_<id>` and `obs_<id>_organic` (1 / 0; empty when the session never reached a watched step). */
export function observationCells(columns: string[], observations: SessionObservation[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const id of columns) {
    const o = observations.find((x) => x.id === id);
    out[`obs_${id}`] = o?.reached ? (o.observed ? 1 : 0) : null;
    out[`obs_${id}_organic`] = o?.reached ? (o.organic ? 1 : 0) : null;
  }
  return out;
}
