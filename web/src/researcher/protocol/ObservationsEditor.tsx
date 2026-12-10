// "Observe": the protocol's hidden observation checklist (Protocol.observations) — things the
// researcher wants to know whether participants do on their own. Evaluated silently during the
// session; neither the participant nor the moderator model ever sees it.
import { useRef, useState } from 'react';
import { ChevronDown, Plus, Trash2 } from 'lucide-react';
import { stepShowsApp, type ObservationItem, type Protocol, type Step } from '@thinkaloud/shared';
import { Field, Input, cn } from '../../ui/index.tsx';
import { FieldGroup, Segmented } from '../components/index.tsx';
import { RulesEditor } from './StepEditors.tsx';
import { STEP_META } from './stepMeta.tsx';
import { LIMITS, observationRuleProblem, slugId } from './validate.ts';

type P = { p: Protocol; onChange: (p: Protocol) => void; onReset?: (label: string, next: Protocol) => void };

const AUTO_ID = /^obs_[a-z0-9]{4,8}$/;
const newId = () => `obs_${Math.random().toString(36).slice(2, 8)}`;

/** A few starting points, so the first item is not a blank form. */
const EXAMPLES: { label: string; make: () => Omit<ObservationItem, 'id'> }[] = [
  { label: 'Clicks something', make: () => ({ label: '', rules: [{ type: 'click_matches', selector: '', text: '' }] }) },
  { label: 'Hovers over something', make: () => ({ label: '', rules: [{ type: 'hover_matches', selector: '', text: '' }] }) },
  { label: 'Says something', make: () => ({ label: '', rules: [{ type: 'said_matches', pattern: '' }] }) },
  { label: 'Opens a page', make: () => ({ label: '', rules: [{ type: 'url_matches', pattern: '' }] }) },
];

export function ObservationsEditor({ p, onChange, onReset = (_l, next) => onChange(next) }: P) {
  const items = p.observations ?? [];
  const [openId, setOpenId] = useState<string | null>(null);
  /**
   * Items added in this visit: their export column follows the name as it is typed. An item that was
   * already saved keeps its column when it is renamed — otherwise results collected before and after
   * the rename would land in two different columns.
   */
  const fresh = useRef(new Set<string>());
  const setItems = (next: ObservationItem[]) => onChange({ ...p, observations: next.length ? next : undefined });
  const update = (i: number, it: ObservationItem) => setItems(items.map((x, j) => (j === i ? it : x)));
  const add = (seed: Omit<ObservationItem, 'id'>) => {
    const it: ObservationItem = { id: newId(), ...seed };
    fresh.current.add(it.id);
    setItems([...items, it]);
    setOpenId(it.id);
  };
  const appSteps = p.steps.filter(stepShowsApp);
  const full = items.length >= LIMITS.observations;

  return (
    <div className="space-y-5" data-testid="observe-editor">
      <div className="rounded-[18px] bg-surface px-5 py-4 ring-1 ring-black/[0.04]">
        <p className="text-[14px] leading-relaxed text-label">
          A private checklist of things you hope participants do on their own — hover a highlight, open another thread, say it looks cluttered.
        </p>
        <p className="mt-1.5 text-[13px] leading-relaxed text-secondary">
          Participants never see it and the moderator is never told, so it cannot steer the session. It does not change task results or scores. Results show who did each thing, when, and whether it was before any hint.
        </p>
      </div>

      {items.length > 0 && (
        <div className="space-y-3">
          {items.map((it, i) => (
            <ItemCard
              key={i}
              item={it}
              index={i}
              steps={p.steps}
              appSteps={appSteps}
              open={openId === it.id || items.length === 1}
              onToggle={() => setOpenId(openId === it.id ? null : it.id)}
              fresh={fresh.current.has(it.id)}
              onChange={(next, keepFresh) => {
                if (next.id !== it.id) {
                  if (openId === it.id) setOpenId(next.id);
                  if (fresh.current.delete(it.id) && keepFresh) fresh.current.add(next.id);
                }
                update(i, next);
              }}
              onRemove={() => onReset(`Removed “${it.label.trim() || `Observation ${i + 1}`}”`, { ...p, observations: items.length > 1 ? items.filter((_, j) => j !== i) : undefined })}
            />
          ))}
        </div>
      )}

      {!full && (
        <div>
          <div className="mb-2 px-1 text-[13px] font-medium text-secondary">{items.length ? 'Add another' : 'Add what you want to observe'}</div>
          <div className="flex flex-wrap gap-2">
            {EXAMPLES.map((e) => (
              <button
                key={e.label}
                type="button"
                onClick={() => add(e.make())}
                className="inline-flex items-center gap-1.5 rounded-full border border-separator bg-white px-3 py-1.5 text-[13px] font-medium text-label hover:border-brand-500/40 hover:bg-brand-500/[0.06] hover:text-brand-500"
                data-testid="add-observation"
              >
                <Plus className="size-3.5" /> {e.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {full && <p className="px-1 text-[13px] text-secondary">A protocol can have up to {LIMITS.observations} observations.</p>}
    </div>
  );
}

function summary(it: ObservationItem, steps: Step[]): string {
  const n = it.rules.length;
  const scoped = (it.steps ?? []).filter((id) => steps.some((s) => s.id === id));
  const where = scoped.length ? `${scoped.length} ${scoped.length === 1 ? 'step' : 'steps'}` : 'every step with the app';
  return `${n === 0 ? 'Nothing to look for yet' : n === 1 ? '1 rule' : `${n} rules`} · ${where}`;
}

function ItemCard({ item, index, steps, appSteps, open, fresh, onToggle, onChange, onRemove }: { item: ObservationItem; index: number; steps: Step[]; appSteps: Step[]; open: boolean; fresh: boolean; onToggle: () => void; onChange: (it: ObservationItem, keepFresh?: boolean) => void; onRemove: () => void }) {
  const scoped = (item.steps ?? []).filter((id) => steps.some((s) => s.id === id));
  const chosen = scoped.length > 0 || item.steps !== undefined;
  const invalid = item.rules.some((r) => observationRuleProblem(r));
  const name = item.label.trim() || `Observation ${index + 1}`;
  const panelId = `obs-panel-${index}`;
  /** A new item's export column follows its name until the column is edited by hand. */
  const setLabel = (label: string) => {
    const follows = fresh && (AUTO_ID.test(item.id) || item.id === slugId(item.label));
    onChange({ ...item, label, ...(follows && slugId(label) ? { id: slugId(label) } : {}) }, true);
  };
  const toggleStep = (id: string) => {
    const next = scoped.includes(id) ? scoped.filter((x) => x !== id) : [...scoped, id];
    onChange({ ...item, steps: next });
  };
  return (
    <section className="rounded-[18px] bg-surface ring-1 ring-black/[0.04]" data-testid="observation-item">
      <div className="flex items-center gap-2 py-2 pl-4 pr-2">
        <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={open ? panelId : undefined} className="flex min-w-0 flex-1 items-center gap-3 rounded-[10px] py-1.5 text-left">
          <ChevronDown className={cn('size-4 shrink-0 text-tertiary transition-transform duration-200', !open && '-rotate-90')} aria-hidden />
          <span className="min-w-0 flex-1">
            <span className={cn('block truncate text-[15px] font-semibold tracking-[-0.01em]', item.label.trim() ? 'text-label' : 'text-tertiary')}>{name}</span>
            <span className="block truncate text-[12px] text-secondary">{summary(item, steps)}</span>
          </span>
          {invalid && <span className="size-1.5 shrink-0 rounded-full bg-sys-red" role="img" aria-label="Has a rule that needs fixing" />}
        </button>
        <button type="button" onClick={onRemove} className="rounded-[10px] p-2 text-tertiary hover:bg-sys-red/10 hover:text-sys-red" aria-label={`Remove ${name}`}>
          <Trash2 className="size-4" />
        </button>
      </div>
      {open && (
        <div id={panelId} className="space-y-4 border-t border-separator p-5">
          <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
            <Field label="Name" hint="For you: shown in results and exports.">
              <Input value={item.label} maxLength={200} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Hovered a highlighted passage" data-testid="observation-label" />
            </Field>
            <Field label="Export column" hint={`obs_${slugId(item.id) || '…'} in the sessions export.`}>
              <Input className="font-mono text-xs" value={item.id} maxLength={48} onChange={(e) => onChange({ ...item, id: e.target.value.replace(/[^A-Za-z0-9_-]+/g, '_') })} aria-label="Export column name" />
            </Field>
          </div>
          <Field label="Note" hint="Optional. What you are looking for and why.">
            <Input value={item.description ?? ''} maxLength={2000} onChange={(e) => onChange({ ...item, description: e.target.value || undefined })} placeholder="e.g. Do they discover that highlights have a tooltip?" />
          </Field>

          <FieldGroup label="Watch during" hint={chosen ? 'Counts in the chosen steps, from when a step starts until its task ends.' : 'Counts whenever the app is on screen: tasks, and instruction or interview steps that show the app.'}>
            <Segmented<'all' | 'chosen'>
              size="sm"
              value={chosen ? 'chosen' : 'all'}
              onChange={(v) => onChange({ ...item, steps: v === 'all' ? undefined : scoped.length ? scoped : [] })}
              options={[{ value: 'all', label: 'Every step with the app' }, { value: 'chosen', label: 'Chosen steps' }]}
            />
            {chosen && (
              <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Steps to watch">
                {steps.length === 0 && <span className="text-[13px] text-secondary">The protocol has no steps yet.</span>}
                {steps.map((s, i) => {
                  const on = scoped.includes(s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleStep(s.id)}
                      title={appSteps.includes(s) ? undefined : 'The app is not shown in this step: only “Says” rules can match here.'}
                      className={cn(
                        'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors',
                        on ? 'border-brand-500 bg-brand-500 text-white' : 'border-separator bg-white text-secondary hover:border-black/20 hover:text-label',
                      )}
                    >
                      <span className={cn('tabular-nums', on ? 'text-white/70' : 'text-tertiary')}>{i + 1}</span>
                      <span className="truncate">{s.title || STEP_META[s.type].label}</span>
                    </button>
                  );
                })}
                {steps.length > 0 && scoped.length === 0 && <p className="w-full pt-1 text-[12px] text-secondary">No step chosen yet — until you choose one, every step with the app is watched.</p>}
              </div>
            )}
          </FieldGroup>

          <FieldGroup label="Counts as observed when" hint="Any one of these is enough. Only the first time in each step is recorded.">
            <RulesEditor mode="observe" max={LIMITS.observationRules} rules={item.rules} problem={observationRuleProblem} onChange={(rules) => onChange({ ...item, rules })} />
          </FieldGroup>
        </div>
      )}
    </section>
  );
}
