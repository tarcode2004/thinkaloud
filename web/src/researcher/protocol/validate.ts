import {
  DEFAULT_CONSENT,
  HOVER_MAX_MS,
  MAX_OBSERVATIONS,
  MAX_OBSERVATION_RULES,
  observationPatternProblem,
  type ObservationItem,
  type ObservationRule,
  type Protocol,
  type Question,
  type Step,
} from '@thinkaloud/shared';

export type IssueLevel = 'error' | 'warning' | 'info';
export interface LocalIssue {
  stepId?: string;
  /** 'general' | 'moderation' | 'consent' | 'observe' for non-step sections */
  section?: 'general' | 'moderation' | 'consent' | 'observe';
  level: IssueLevel;
  message: string;
}

const PLACEHOLDER = /…|\.\.\.|\bTODO\b|Describe what success looks like/i;
// Phrases that tend to lead participants or reveal the path.
const LEADING = [
  /\b(was|is|did you find) (it|that|this) (easy|simple|intuitive|clear|helpful|great)\b/i,
  /\bdon'?t you (think|agree)\b/i,
  /\bhow (easy|great|good|helpful) (was|is)\b/i,
  /\bwouldn'?t you\b/i,
];
const REVEALING = /\b(click|tap|press|select) (on )?(the )?["'“]?[A-Z][\w ]{1,24}["'”]? (button|link|tab|menu|icon)\b/;

function checkQuestion(q: Question, stepId: string, label: string, out: LocalIssue[]) {
  if (!q.prompt?.trim()) out.push({ stepId, level: 'error', message: `${label}: question text is empty.` });
  if ((q.kind === 'single_choice' || q.kind === 'multi_choice') && (q.options?.filter((o) => o.trim()).length ?? 0) < 2)
    out.push({ stepId, level: 'error', message: `${label}: choice questions need at least 2 options.` });
  if (q.kind === 'rating' && q.scale && q.scale.min >= q.scale.max) out.push({ stepId, level: 'error', message: `${label}: rating scale minimum must be below the maximum.` });
  if (q.prompt && LEADING.some((r) => r.test(q.prompt))) out.push({ stepId, level: 'warning', message: `${label}: wording may be leading. Prefer open, neutral phrasing ("How was that?").` });
  if (q.prompt && /\band\b.*\?/.test(q.prompt) && /\b(how|what|why)\b.*\band (how|what|why)\b/i.test(q.prompt))
    out.push({ stepId, level: 'warning', message: `${label}: looks double-barreled. Ask one thing at a time.` });
}

export function validateStep(s: Step, i: number): LocalIssue[] {
  const out: LocalIssue[] = [];
  const label = s.title?.trim() || `Step ${i + 1}`;
  switch (s.type) {
    case 'instruction':
      if (!s.script?.trim()) out.push({ stepId: s.id, level: 'error', message: `${label}: the moderator has nothing to say (script is empty).` });
      break;
    case 'question':
      checkQuestion(s.question, s.id, label, out);
      break;
    case 'task':
      if (!s.instruction?.trim()) out.push({ stepId: s.id, level: 'error', message: `${label}: task instruction is empty.` });
      else if (PLACEHOLDER.test(s.instruction)) out.push({ stepId: s.id, level: 'warning', message: `${label}: instruction still contains placeholder text ("…").` });
      if (!s.successCriteria?.trim() || PLACEHOLDER.test(s.successCriteria))
        out.push({ stepId: s.id, level: 'warning', message: `${label}: add hidden success criteria so the moderator and analysis know what "done" means.` });
      if (!s.successRules?.length) out.push({ stepId: s.id, level: 'info', message: `${label}: no automatic success rules. Outcome will be judged by the AI from behaviour and speech.` });
      for (const r of s.successRules ?? []) {
        const empty =
          (r.type === 'url_matches' && !r.pattern?.trim()) ||
          (r.type === 'element_visible' && !r.selector?.trim()) ||
          (r.type === 'text_visible' && !r.text?.trim()) ||
          (r.type === 'click_matches' && !r.selector?.trim() && !r.text?.trim()) ||
          (r.type === 'custom_event' && !r.name?.trim());
        if (empty) out.push({ stepId: s.id, level: 'error', message: `${label}: a success rule is incomplete.` });
        if (r.type === 'url_matches' && r.pattern) {
          try {
            new RegExp(r.pattern);
          } catch {
            out.push({ stepId: s.id, level: 'error', message: `${label}: URL pattern "${r.pattern}" is not a valid regular expression.` });
          }
        }
      }
      if (s.softLimitSec && s.timeLimitSec && s.softLimitSec >= s.timeLimitSec)
        out.push({ stepId: s.id, level: 'warning', message: `${label}: the check-in comes at or after the time limit, so it never happens. Make it shorter than the time limit.` });
      if (s.instruction && REVEALING.test(s.instruction)) out.push({ stepId: s.id, level: 'warning', message: `${label}: instruction names a UI control. Describe the goal, not the path.` });
      if (s.instruction && LEADING.some((r) => r.test(s.instruction))) out.push({ stepId: s.id, level: 'warning', message: `${label}: instruction may be leading.` });
      s.postTaskQuestions?.forEach((q, j) => checkQuestion(q, s.id, `${label} › follow-up ${j + 1}`, out));
      break;
    case 'questionnaire':
      if (s.instrument === 'custom') {
        if (!s.questions?.length) out.push({ stepId: s.id, level: 'error', message: `${label}: custom questionnaire has no questions.` });
        s.questions?.forEach((q, j) => checkQuestion(q, s.id, `${label} › item ${j + 1}`, out));
      }
      break;
    case 'interview':
      if (!s.questions?.filter((q) => q.trim()).length) out.push({ stepId: s.id, level: 'error', message: `${label}: interview has no questions.` });
      s.questions?.forEach((q, j) => {
        if (LEADING.some((r) => r.test(q))) out.push({ stepId: s.id, level: 'warning', message: `${label} › Q${j + 1}: wording may be leading.` });
      });
      break;
  }
  return out;
}

// ── Observation checklist ────────────────────────────────────────────────────

/** Can the browser parse this as a CSS selector? (The tested app's own engine decides in the end.) */
export function selectorProblem(selector: string): string | null {
  const sel = selector.trim();
  if (!sel) return null;
  if (/[<{}\n\r]/.test(sel)) return 'This is not a CSS selector';
  try {
    document.createDocumentFragment().querySelector(sel);
    return null;
  } catch {
    return 'This is not a valid CSS selector';
  }
}

/** Why an observation rule cannot be used as it is (null = fine). Mirrors the server's checks. */
export function observationRuleProblem(r: ObservationRule): string | null {
  switch (r.type) {
    case 'said_matches':
      return r.pattern.trim() ? observationPatternProblem(r.pattern) : 'Enter the words to listen for';
    case 'url_matches':
      return r.pattern.trim() ? observationPatternProblem(r.pattern) : 'Enter a URL pattern';
    case 'element_visible':
      return r.selector.trim() ? selectorProblem(r.selector) : 'Enter a CSS selector';
    case 'text_visible':
      return r.text.trim() ? null : 'Enter the text to look for';
    case 'custom_event':
      return r.name.trim() ? null : 'Enter the event name';
    case 'click_matches':
    case 'hover_matches':
      if (!r.selector?.trim() && !r.text?.trim()) return 'Enter a selector, a text, or both';
      return selectorProblem(r.selector ?? '');
  }
}

export const slugId = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

function validateObservations(p: Protocol): LocalIssue[] {
  const out: LocalIssue[] = [];
  const items = p.observations ?? [];
  const stepIds = new Set(p.steps.map((s) => s.id));
  const seen = new Set<string>();
  items.forEach((it, i) => {
    const label = it.label.trim() || `Observation ${i + 1}`;
    if (!it.label.trim()) out.push({ section: 'observe', level: 'warning', message: `Observation ${i + 1} has no name. It is saved as "Observation ${i + 1}".` });
    if (!it.rules.length) out.push({ section: 'observe', level: 'warning', message: `${label}: nothing to look for yet, so it can never be observed.` });
    const bad = it.rules.filter((r) => observationRuleProblem(r)).length;
    if (bad) out.push({ section: 'observe', level: 'error', message: `${label}: ${bad === 1 ? 'a rule is' : `${bad} rules are`} incomplete or not valid, and ${bad === 1 ? 'is' : 'are'} not saved until fixed.` });
    if (it.steps?.length && !it.steps.some((id) => stepIds.has(id))) out.push({ section: 'observe', level: 'warning', message: `${label}: the steps it was limited to no longer exist, so it is watched in every step with the app.` });
    const id = slugId(it.id);
    if (id && seen.has(id)) out.push({ section: 'observe', level: 'warning', message: `${label}: another observation uses the export name "${id}". A number is added to keep them apart.` });
    seen.add(id);
  });
  if (items.length > MAX_OBSERVATIONS) out.push({ section: 'observe', level: 'error', message: `A protocol can have at most ${MAX_OBSERVATIONS} observations. The ones after that are not saved.` });
  return out;
}

/** The checklist as the server accepts it: usable rules only, unique ids, existing steps. */
function fitObservations(p: Protocol): ObservationItem[] | undefined {
  if (!p.observations) return undefined;
  const stepIds = new Set(p.steps.map((s) => s.id));
  const used = new Set<string>();
  return p.observations.slice(0, MAX_OBSERVATIONS).map((it, i) => {
    const base = slugId(it.id) || slugId(it.label) || `obs_${i + 1}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
    used.add(id);
    const steps = (it.steps ?? []).filter((s) => stepIds.has(s));
    return {
      id,
      label: it.label.trim().slice(0, 200),
      ...(it.description?.trim() ? { description: it.description.trim().slice(0, 2000) } : {}),
      ...(steps.length ? { steps } : {}),
      rules: it.rules
        .filter((r) => !observationRuleProblem(r))
        .slice(0, MAX_OBSERVATION_RULES)
        .map((r): ObservationRule => {
          if (r.type === 'click_matches') return { type: r.type, ...(r.selector?.trim() ? { selector: r.selector.trim() } : {}), ...(r.text?.trim() ? { text: r.text.trim() } : {}) };
          if (r.type === 'hover_matches')
            return { type: r.type, ...(r.selector?.trim() ? { selector: r.selector.trim() } : {}), ...(r.text?.trim() ? { text: r.text.trim() } : {}), ...(r.minMs ? { minMs: fit(r.minMs, [100, HOVER_MAX_MS], true) } : {}) };
          return r;
        }),
    };
  });
}

export function validateProtocol(p: Protocol): LocalIssue[] {
  const out: LocalIssue[] = [];
  if (!p.steps.length) out.push({ level: 'error', section: 'general', message: 'The protocol has no steps yet.' });
  if (!p.steps.some((s) => s.type === 'task')) out.push({ level: 'info', section: 'general', message: 'No tasks. That is fine for an interview-only study.' });
  if (!p.researchGoals.filter((g) => g.trim()).length) out.push({ level: 'warning', section: 'general', message: 'Add research goals. The moderator and AI synthesis use them for focus.' });
  if (!p.intro.trim()) out.push({ level: 'warning', section: 'general', message: 'Intro is empty. Participants should hear the AI disclosure and the think-aloud request.' });
  else if (!/\bAI\b|artificial|automated/i.test(p.intro)) out.push({ level: 'warning', section: 'general', message: 'Intro does not disclose that the moderator is an AI (EU AI Act Art. 50).' });
  if (!p.consent.text.trim()) out.push({ level: 'error', section: 'consent', message: 'Consent text is empty.' });
  if (!p.consent.version.trim()) out.push({ level: 'warning', section: 'consent', message: `Consent version is empty. It is saved as "${DEFAULT_CONSENT.version}" until you enter one.` });
  if (p.steps.length > LIMITS.steps) out.push({ level: 'error', section: 'general', message: `A protocol can have at most ${LIMITS.steps} steps.` });
  const ids = new Set<string>();
  p.steps.forEach((s) => {
    if (ids.has(s.id)) out.push({ stepId: s.id, level: 'error', message: `Duplicate step id "${s.id}".` });
    ids.add(s.id);
  });
  p.steps.forEach((s, i) => out.push(...validateStep(s, i)));
  if (p.moderation.style !== 'unmoderated' && p.moderation.silencePromptSeconds > 0 && p.moderation.silencePromptSeconds < 5)
    out.push({ level: 'warning', section: 'moderation', message: 'Silence nudges under 5 s interrupt natural thinking. 5–15 s is recommended.' });
  out.push(...validateObservations(p));
  return out;
}

export function issueCounts(issues: LocalIssue[]) {
  return {
    error: issues.filter((i) => i.level === 'error').length,
    warning: issues.filter((i) => i.level === 'warning').length,
    info: issues.filter((i) => i.level === 'info').length,
  };
}

// ── Server limits ────────────────────────────────────────────────────────────
// Mirrors server/src/lib/protocolSchema.ts. A value outside these ranges makes the server reject the
// whole save (400), which would leave the editor stuck on "Not saved" for a typo in one number field.

export const LIMITS = {
  steps: 200,
  title: 300,
  estimatedMinutes: [1, 600],
  exploreSeconds: [0, 3600],
  timeLimitSec: [0, 7200],
  optimalPathLength: [1, 1000],
  firstAfterSec: [0, 3600],
  gapSec: [5, 3600],
  followUps: [0, 10],
  silencePromptSeconds: [0, 600],
  generalPrompts: 10,
  probes: 30,
  options: 50,
  goals: 50,
  customRules: 50,
  interviewQuestions: 50,
  postTaskQuestions: 30,
  questionnaireItems: 100,
  successRules: 20,
  observations: MAX_OBSERVATIONS,
  observationRules: MAX_OBSERVATION_RULES,
} as const;

function fit(n: number | undefined, [min, max]: readonly [number, number], integer = false): number | undefined {
  if (n == null || !Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, integer ? Math.round(n) : n));
}

/**
 * The protocol as it is sent to the server: numbers brought into the ranges the server accepts and
 * required strings filled. The draft in the editor is left alone (fields settle on blur), so typing
 * "3" on the way to "30" never fails a save.
 */
export function fitServerLimits(p: Protocol): Protocol {
  return {
    ...p,
    title: p.title.slice(0, LIMITS.title),
    estimatedMinutes: fit(p.estimatedMinutes, LIMITS.estimatedMinutes) ?? 15,
    ...(p.observations ? { observations: fitObservations(p) } : {}),
    consent: { ...p.consent, version: p.consent.version.trim().slice(0, 50) || DEFAULT_CONSENT.version },
    moderation: {
      ...p.moderation,
      silencePromptSeconds: fit(p.moderation.silencePromptSeconds, LIMITS.silencePromptSeconds) ?? 0,
      maxProbesPerStep: fit(p.moderation.maxProbesPerStep, LIMITS.followUps, true) ?? 0,
    },
    steps: p.steps.map((s): Step => {
      const title = s.title.slice(0, LIMITS.title);
      switch (s.type) {
        case 'instruction':
          return { ...s, title, exploreSeconds: fit(s.exploreSeconds, LIMITS.exploreSeconds) };
        case 'task':
          return {
            ...s,
            title,
            timeLimitSec: fit(s.timeLimitSec, LIMITS.timeLimitSec),
            softLimitSec: fit(s.softLimitSec, LIMITS.timeLimitSec),
            optimalPathLength: fit(s.optimalPathLength, LIMITS.optimalPathLength, true),
            assistance: s.assistance && {
              ...s.assistance,
              firstAfterSec: fit(s.assistance.firstAfterSec, LIMITS.firstAfterSec),
              gapSec: fit(s.assistance.gapSec, LIMITS.gapSec),
            },
          };
        case 'interview':
          return { ...s, title, maxFollowUps: fit(s.maxFollowUps, LIMITS.followUps, true) };
        default:
          return { ...s, title };
      }
    }),
  };
}
