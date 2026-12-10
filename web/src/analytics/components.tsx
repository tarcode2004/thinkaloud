import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Download } from 'lucide-react';
import type { Interval, TaskOutcome } from '@thinkaloud/shared';
import { cn } from '../ui/index.tsx';
import { apiDownload, apiIsCrossOrigin, apiUrl } from '../lib/api.ts';
import { OUTCOME_META } from './format.ts';

export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  size = 'md',
  className,
  label,
}: {
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  /** Accessible name of the group (what is being chosen). */
  label?: string;
}) {
  // Radio-group keyboard pattern: one tab stop, arrow keys move the selection.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir || !options.length) return;
    e.preventDefault();
    const i = options.findIndex((o) => o.value === value);
    const next = options[(Math.max(0, i) + dir + options.length) % options.length];
    onChange(next.value);
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    buttons[options.indexOf(next)]?.focus();
  };
  const hasSelection = options.some((o) => o.value === value);
  return (
    <div className={cn('inline-flex rounded-[9px] bg-black/[0.06] p-[2px]', className)} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((o, i) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value || (!hasSelection && i === 0) ? 0 : -1}
          onClick={() => onChange(o.value)}
          className={cn(
            'rounded-[7px] font-medium tabular-nums outline-none transition-all duration-200 ease-apple focus-visible:ring-2 focus-visible:ring-brand-500/60 motion-reduce:transition-none',
            size === 'sm' ? 'px-2.5 py-0.5 text-[12px]' : 'px-3 py-1 text-[13px]',
            value === o.value ? 'bg-white text-label shadow-[0_1px_3px_rgba(0,0,0,.12),0_0_0_0.5px_rgba(0,0,0,.04)]' : 'text-secondary hover:text-label',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function SectionTitle({ title, caption, actions }: { title: ReactNode; caption?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="text-[22px] font-semibold tracking-[-0.015em] text-label">{title}</h2>
        {caption && <p className="mt-0.5 text-[13px] text-secondary">{caption}</p>}
      </div>
      {actions}
    </div>
  );
}

export function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('rounded-[18px] bg-surface shadow-[0_1px_2px_rgba(0,0,0,.04),0_4px_16px_rgba(0,0,0,.04)] ring-1 ring-black/[0.04]', className)}>{children}</div>;
}

/** Decorative status/identity dot: always paired with a text label, so hidden from assistive tech. */
export function Dot({ color, className }: { color: string; className?: string }) {
  return <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', className)} style={{ background: color }} />;
}

/** Horizontal bar to the estimate with a thin CI whisker; domain [0, max]. */
export function CIBar({ ci, color, max = 1, width = 120 }: { ci: Interval | null; color: string; max?: number; width?: number }) {
  if (!ci) return <div className="h-1.5 rounded-full bg-fill" style={{ width }} />;
  const x = (v: number) => `${Math.max(0, Math.min(1, v / max)) * 100}%`;
  // The bar is a picture of the numbers printed next to it; the tooltip states the interval in full.
  const f = (v: number) => (max === 1 ? `${Math.round(v * 100)}%` : String(Math.round(v * 10) / 10));
  return (
    <div className="relative h-3" style={{ width }} aria-hidden title={`${f(ci.estimate)}, ${Math.round(ci.level * 100)}% confidence interval ${f(ci.low)}–${f(ci.high)}`}>
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-fill" />
      <div className="absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full" style={{ width: x(ci.estimate), background: color }} />
      <div className="absolute top-1/2 h-px -translate-y-1/2 bg-label/70" style={{ left: x(ci.low), width: `calc(${x(ci.high)} - ${x(ci.low)})` }} />
      <div className="absolute top-[3px] h-[6px] w-px bg-label/70" style={{ left: x(ci.low) }} />
      <div className="absolute top-[3px] h-[6px] w-px bg-label/70" style={{ left: x(ci.high) }} />
    </div>
  );
}

/** Stacked outcome bar (counts). */
export function OutcomeBar({ outcomes, width = 120 }: { outcomes: Record<TaskOutcome, number>; width?: number }) {
  const total = Object.values(outcomes).reduce((s, v) => s + v, 0);
  if (!total) return <div className="h-1.5 rounded-full bg-fill" style={{ width }} role="img" aria-label="No attempts" />;
  const order: TaskOutcome[] = ['success', 'partial', 'failure', 'abandoned', 'timeout'];
  const text = order.filter((o) => outcomes[o]).map((o) => `${OUTCOME_META[o].label}: ${outcomes[o]}`).join(' · ');
  return (
    <div className="flex h-1.5 gap-[2px] overflow-hidden rounded-full" style={{ width }} title={text} role="img" aria-label={text}>
      {order
        .filter((o) => outcomes[o])
        .map((o) => (
          <div key={o} style={{ flex: outcomes[o], background: OUTCOME_META[o].color }} />
        ))}
    </div>
  );
}

export function OutcomeDots({ outcomes, total }: { outcomes: TaskOutcome[]; total: number }) {
  return (
    <span
      className="inline-flex items-center gap-1"
      role="img"
      aria-label={Array.from({ length: Math.max(total, outcomes.length) }, (_, i) => `Task ${i + 1}: ${outcomes[i] ? OUTCOME_META[outcomes[i]].label : 'not reached'}`).join(', ')}
    >
      {Array.from({ length: Math.max(total, outcomes.length) }, (_, i) => {
        const o = outcomes[i];
        return <span key={i} title={o ? OUTCOME_META[o].label : 'Not reached'} className={cn('size-2 rounded-full', !o && 'ring-1 ring-inset ring-black/15')} style={o ? { background: OUTCOME_META[o].color } : undefined} />;
      })}
    </span>
  );
}

export function Popover({ trigger, children, align = 'right' }: { trigger: (toggle: () => void, open: boolean) => ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', h);
    document.addEventListener('keydown', k);
    return () => (document.removeEventListener('mousedown', h), document.removeEventListener('keydown', k));
  }, [open]);
  return (
    <div className="relative" ref={ref}>
      {trigger(() => setOpen((o) => !o), open)}
      {open && (
        <div
          className={cn(
            'absolute z-40 mt-2 min-w-[220px] rounded-[14px] bg-white p-1.5 shadow-[0_10px_40px_rgba(0,0,0,.16),0_0_0_0.5px_rgba(0,0,0,.08)] animate-[ta-sheet_.25s_cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none',
            align === 'right' ? 'right-0' : 'left-0',
          )}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function ExportMenu({ studyId, includePreview }: { studyId: string; includePreview: boolean }) {
  const tables = [
    ['sessions', 'Sessions', 'One row per participant, with scores'],
    ['tasks', 'Task results', 'Outcome, time and SEQ per task'],
    ['answers', 'Answers', 'Every questionnaire and open answer'],
    ['events', 'Event log', 'Clicks, navigation, transcript, errors'],
  ] as const;
  const [excludePii, setExcludePii] = useState(false);
  const path = (t: string, f: string) => `/api/studies/${studyId}/export?table=${t}&format=${f}${includePreview ? '&includePreview=1' : ''}${excludePii ? '&excludePii=1' : ''}`;
  const href = (t: string, f: string) => apiUrl(path(t, f));
  // Cross-origin API: a plain link can't carry the bearer token, so fetch and save the file instead.
  const onDownload = (t: string, f: string) => (e: React.MouseEvent) => {
    if (!apiIsCrossOrigin()) return;
    e.preventDefault();
    void apiDownload(path(t, f), `${t}.${f}`).catch(() => {});
  };
  return (
    <Popover
      trigger={(toggle, open) => (
        <button onClick={toggle} aria-haspopup="true" aria-expanded={open} className="inline-flex h-8 items-center gap-1.5 rounded-full bg-fill px-3.5 text-[13px] font-medium text-label transition-colors hover:bg-black/[0.07]">
          <Download className="size-3.5" strokeWidth={1.75} /> Export <ChevronDown className="size-3 text-tertiary" strokeWidth={2} />
        </button>
      )}
    >
      {() => (
        <div className="w-[320px] py-1">
          {tables.map(([t, label, desc]) => (
            <div key={t} className="flex items-center justify-between gap-4 rounded-[10px] px-3 py-2 hover:bg-black/[0.04]">
              <div>
                <div className="text-[13px] font-medium text-label">{label}</div>
                <div className="text-[12px] text-tertiary">{desc}</div>
              </div>
              <div className="flex gap-1 text-[12px] font-medium">
                <a className="rounded-full px-2 py-0.5 text-brand-500 hover:bg-brand-500/10" href={href(t, 'csv')} onClick={onDownload(t, 'csv')} download>
                  CSV
                </a>
                <a className="rounded-full px-2 py-0.5 text-brand-500 hover:bg-brand-500/10" href={href(t, 'json')} onClick={onDownload(t, 'json')} download>
                  JSON
                </a>
              </div>
            </div>
          ))}
          <div className="mx-3 mt-1.5 border-t border-separator pb-1 pt-3">
            <Switch checked={excludePii} onChange={setExcludePii} label={<span className="text-label">Exclude personal information</span>} />
            <p className="mt-1.5 text-[12px] leading-snug text-tertiary">Leaves out names, emails, typed signatures and other fields marked personal.</p>
          </div>
        </div>
      )}
    </Popover>
  );
}

/** Tiny iOS-style switch with inline label. */
export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode }) {
  return (
    <label className="inline-flex cursor-pointer select-none items-center gap-2 text-[13px] text-secondary">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn('relative inline-flex h-[18px] w-[30px] shrink-0 rounded-full outline-none transition-colors duration-200 focus-visible:ring-4 focus-visible:ring-brand-500/30 motion-reduce:transition-none', checked ? 'bg-sys-green' : 'bg-black/25')}
      >
        <span className={cn('absolute top-[2px] size-[14px] rounded-full bg-white shadow transition-transform duration-200 ease-apple motion-reduce:transition-none', checked ? 'translate-x-[14px]' : 'translate-x-[2px]')} />
      </button>
      {label}
    </label>
  );
}

export function Empty({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="rounded-[22px] bg-surface px-8 py-16 text-center ring-1 ring-black/[0.04]">
      <div className="text-[20px] font-semibold tracking-[-0.015em] text-label">{title}</div>
      {children && <div className="mx-auto mt-1.5 max-w-md text-[15px] leading-relaxed text-secondary">{children}</div>}
    </div>
  );
}
