import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Link } from 'react-router';
import { DEFAULT_CLOSING, DEFAULT_CONSENT, DEFAULT_INTRO, REALTIME_VOICES, type ModerationStyle, type ProbingLevel, type Protocol } from '@thinkaloud/shared';
import { Field, Input, Select, Textarea, cn } from '../../ui/index.tsx';
import { FormSection, Group, NumberInput, Row, Segmented, StringListEditor, Switch, FieldGroup } from '../components/index.tsx';
import { Markdown } from '../components/rich.tsx';
import { HiddenLabel } from './StepEditors.tsx';
import { LIMITS } from './validate.ts';

type P = { p: Protocol; onChange: (p: Protocol) => void };
/** `onReset` replaces the protocol like `onChange`, but offers Undo (used for "reset to default"). */
type Resettable = P & { onReset?: (label: string, next: Protocol) => void };

export function GeneralSettings({ p, onChange, onReset = (_l, next) => onChange(next) }: Resettable) {
  return (
    <div className="space-y-5">
      <FormSection title="Basics">
        <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
          <Field label="Title" hint="Shown to participants on the welcome screen.">
            <Input value={p.title} maxLength={LIMITS.title} onChange={(e) => onChange({ ...p, title: e.target.value })} />
          </Field>
          <Field label="Estimated duration">
            <NumberInput integer value={p.estimatedMinutes} min={LIMITS.estimatedMinutes[0]} max={LIMITS.estimatedMinutes[1]} suffix="min" onChange={(v) => onChange({ ...p, estimatedMinutes: v ?? 1 })} />
          </Field>
        </div>
        <div className="flex items-center gap-4 border-t border-separator pt-4">
          <div className="flex-1">
            <div className="text-[14px]">Randomize task order</div>
            <div className="text-[12px] text-secondary">Shuffles tasks for each participant to reduce order and learning effects. Other steps stay in place.</div>
          </div>
          <Switch checked={p.randomizeTasks} onChange={(v) => onChange({ ...p, randomizeTasks: v })} label="Randomize task order" />
        </div>
        <div className="flex items-center gap-4 border-t border-separator pt-4">
          <div className="flex-1">
            <div className="text-[14px]">Desktop or laptop only</div>
            <div className="text-[12px] text-secondary">Phones and tablets are asked to switch to a computer before consent. No session is started, so it does not count towards a participant limit.</div>
          </div>
          <span data-testid="desktop-only">
            <Switch checked={!!p.requirements?.desktopOnly} onChange={(v) => onChange({ ...p, requirements: v ? { ...p.requirements, desktopOnly: true } : undefined })} label="Desktop or laptop only" />
          </span>
        </div>
      </FormSection>
      <FormSection title={<HiddenLabel>Research context</HiddenLabel>} description="Gives the moderator and the AI synthesis focus. It is never used to help participants.">
        <FieldGroup label="Research goals">
          <StringListEditor max={LIMITS.goals} itemLabel="Research goal" items={p.researchGoals} onChange={(researchGoals) => onChange({ ...p, researchGoals })} placeholder="e.g. Find where people get stuck in checkout" addLabel="Add goal" />
        </FieldGroup>
        <Field label="Product context" hint="What the product is and who it is for.">
          <Textarea rows={3} value={p.productContext} onChange={(e) => onChange({ ...p, productContext: e.target.value })} placeholder="e.g. An online plant shop for first-time plant owners…" />
        </Field>
      </FormSection>
      <FormSection title="Spoken intro and closing" description="The intro should disclose that the moderator is an AI, say we are testing the product and not the participant, and ask them to think aloud.">
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label htmlFor="protocol-intro" className="text-[13px] font-medium text-secondary">Intro</label>
            {p.intro !== DEFAULT_INTRO && <ResetBtn onClick={() => onReset('Intro reset to the default', { ...p, intro: DEFAULT_INTRO })} />}
          </div>
          <Textarea id="protocol-intro" rows={5} value={p.intro} onChange={(e) => onChange({ ...p, intro: e.target.value })} />
        </div>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label htmlFor="protocol-closing" className="text-[13px] font-medium text-secondary">Closing</label>
            {p.closing !== DEFAULT_CLOSING && <ResetBtn onClick={() => onReset('Closing reset to the default', { ...p, closing: DEFAULT_CLOSING })} />}
          </div>
          <Textarea id="protocol-closing" rows={3} value={p.closing} onChange={(e) => onChange({ ...p, closing: e.target.value })} />
        </div>
      </FormSection>
    </div>
  );
}

function ResetBtn({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-normal text-secondary hover:bg-black/[0.05] hover:text-label">
      <RotateCcw className="size-3" /> Reset to default
    </button>
  );
}

export const STYLES: { value: ModerationStyle; label: string; description: string }[] = [
  { value: 'think_aloud_concurrent', label: 'Concurrent think-aloud', description: 'Participants narrate while doing tasks. Neutral nudges when they go quiet, probes after each task. Recommended.' },
  { value: 'think_aloud_retrospective', label: 'Retrospective think-aloud', description: 'Tasks are done silently, then discussed afterwards. Cleaner task times, less live insight.' },
  { value: 'interview', label: 'Interview-led', description: 'Conversation first. The app is shown only when a task needs it.' },
  { value: 'unmoderated', label: 'Unmoderated', description: 'The AI only reads instructions and collects answers. It never probes.' },
];

const LANGUAGES: [string, string][] = [
  ['en', 'English'], ['de', 'German'], ['fr', 'French'], ['es', 'Spanish'], ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'], ['sv', 'Swedish'],
  ['da', 'Danish'], ['no', 'Norwegian'], ['fi', 'Finnish'], ['pl', 'Polish'], ['cs', 'Czech'], ['tr', 'Turkish'], ['ru', 'Russian'], ['uk', 'Ukrainian'],
  ['el', 'Greek'], ['ar', 'Arabic'], ['he', 'Hebrew'], ['hi', 'Hindi'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'], ['id', 'Indonesian'], ['vi', 'Vietnamese'], ['th', 'Thai'],
];

export function ModerationSettingsEditor({ p, onChange }: P) {
  const m = p.moderation;
  const set = (patch: Partial<Protocol['moderation']>) => onChange({ ...p, moderation: { ...m, ...patch } });
  return (
    <div className="space-y-5">
      <FormSection title="Moderation style">
        <div className="grid gap-2 sm:grid-cols-2">
          {STYLES.map((s) => (
            <button
              key={s.value}
              type="button"
              aria-pressed={m.style === s.value}
              onClick={() => set({ style: s.value })}
              className={cn('rounded-[14px] border p-3.5 text-left transition', m.style === s.value ? 'border-brand-500 bg-brand-500/[0.04] ring-2 ring-brand-500/20' : 'border-separator hover:border-black/15')}
            >
              <div className="flex items-center gap-2 text-sm font-semibold">
                <span className={cn('size-3.5 rounded-full border-2', m.style === s.value ? 'border-brand-500 bg-brand-500 shadow-[inset_0_0_0_2px_white]' : 'border-black/15')} />
                {s.label}
              </div>
              <p className="mt-1 pl-5.5 text-xs leading-relaxed text-secondary">{s.description}</p>
            </button>
          ))}
        </div>
      </FormSection>

      <FormSection title="Probing" description="Open-ended first, one question at a time, never double-barreled. These limits keep the moderator from steering.">
        <FieldGroup label="Probing depth">
          <Segmented<ProbingLevel>
            value={m.probingLevel}
            onChange={(probingLevel) => set({ probingLevel })}
            options={[
              { value: 'none', label: 'None', hint: 'No follow-ups' },
              { value: 'light', label: 'Light', hint: 'Occasional clarifications' },
              { value: 'moderate', label: 'Moderate', hint: 'Follow-up on notable moments' },
              { value: 'deep', label: 'Deep', hint: 'Probe funnel: why → why' },
            ]}
          />
        </FieldGroup>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Max probes per step" hint="Hard cap on AI follow-ups per task or question.">
            <NumberInput integer value={m.maxProbesPerStep} min={0} max={10} onChange={(v) => set({ maxProbesPerStep: v ?? 0 })} />
          </Field>
          <FieldGroup label={`Silence nudge: ${m.silencePromptSeconds ? `after ${m.silencePromptSeconds}s` : 'off'}`} hint='"Keep talking. What are you thinking?" 5–15 s recommended. Never mid-action.'>
            <input
              type="range"
              min={0}
              max={60}
              step={1}
              value={m.silencePromptSeconds}
              onChange={(e) => set({ silencePromptSeconds: Number(e.target.value) })}
              aria-label="Silence nudge, seconds (0 turns it off)"
              aria-valuetext={m.silencePromptSeconds ? `${m.silencePromptSeconds} seconds` : 'Off'}
              className="mt-3 w-full accent-brand-500"
            />
          </FieldGroup>
        </div>
        <Group className="-mx-1 bg-canvas ring-0">
          <Row label="Probe on behaviour" description='Notices errors, rage clicks and backtracking: "I noticed you went back. What were you looking for?"'><Switch checked={m.probeOnBehavior} onChange={(v) => set({ probeOnBehavior: v })} label="Probe on behaviour" /></Row>
          <Row label="Allow closed questions" description="Yes/no or either/or, only to confirm after an open question."><Switch checked={m.allowClosedQuestions} onChange={(v) => set({ allowClosedQuestions: v })} label="Allow closed questions" /></Row>
          <Row label="Allow typing instead of speaking" description="For participants who cannot or prefer not to use a microphone."><Switch checked={m.allowTextFallback} onChange={(v) => set({ allowTextFallback: v })} label="Allow typing" /></Row>
          <Row label="Ask how each task went" description='After "I’m done": "How do you feel that went?" Turn it off to go straight to the outcome and your post-task questions.'><Switch checked={m.taskWrapUp !== false} onChange={(v) => set({ taskWrapUp: v })} label="Ask how each task went" /></Row>
        </Group>
      </FormSection>

      <FormSection title="Voice and persona">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Language" hint="The moderator speaks and transcribes in this language.">
            <Select value={m.language} onChange={(e) => set({ language: e.target.value })}>
              {!LANGUAGES.some(([c]) => c === m.language) && <option value={m.language}>{m.language}</option>}
              {LANGUAGES.map(([c, l]) => (
                <option key={c} value={c}>{l} ({c})</option>
              ))}
            </Select>
          </Field>
          <Field label="Voice">
            <Select value={m.voice} onChange={(e) => set({ voice: e.target.value })}>
              {REALTIME_VOICES.map((v) => (
                <option key={v} value={v}>{v.charAt(0).toUpperCase() + v.slice(1)}{v === 'marin' || v === 'cedar' ? ' (most natural)' : ''}</option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label="Tone" hint="Persona guidance. Neutrality rules always apply.">
          <Input value={m.tone} maxLength={1000} onChange={(e) => set({ tone: e.target.value })} placeholder="warm, calm, curious and strictly neutral" />
        </Field>
        <FieldGroup label="Custom rules" hint="Extra guardrails appended verbatim to the moderator's rules.">
          <StringListEditor max={LIMITS.customRules} itemLabel="Custom rule" items={m.customRules} onChange={(customRules) => set({ customRules })} placeholder="e.g. Never mention competitor products by name." addLabel="Add rule" />
        </FieldGroup>
      </FormSection>
    </div>
  );
}

export function ConsentSettingsEditor({ p, onChange, onReset = (_l, next) => onChange(next) }: Resettable) {
  const c = p.consent;
  const set = (patch: Partial<Protocol['consent']>) => onChange({ ...p, consent: { ...c, ...patch } });
  const [mode, setMode] = useState<'split' | 'write' | 'preview'>('split');
  return (
    <div className="space-y-5">
      <FormSection
        title="Consent text"
        description={
          <>
            Used when the study’s consent form is off. For an uploaded document, participant questions and consent checks, use{' '}
            <Link to="../../consent" relative="path" className="text-brand-500 hover:underline">Consent</Link>.
          </>
        }
        actions={
          <div className="flex items-center gap-2">
            {c.text !== DEFAULT_CONSENT.text && <button type="button" onClick={() => onReset('Consent text reset to the default', { ...p, consent: { ...c, text: DEFAULT_CONSENT.text } })} className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs text-secondary hover:bg-black/[0.05]"><RotateCcw className="size-3" /> Reset to default</button>}
            <Segmented size="sm" value={mode} onChange={setMode} options={[{ value: 'write', label: 'Write' }, { value: 'split', label: 'Split' }, { value: 'preview', label: 'Preview' }]} />
          </div>
        }
      >
        <div className={cn('grid gap-3', mode === 'split' && 'lg:grid-cols-2')}>
          {mode !== 'preview' && <Textarea rows={18} value={c.text} maxLength={50_000} aria-label="Consent text (Markdown)" onChange={(e) => set({ text: e.target.value })} className="font-mono text-xs leading-relaxed" />}
          {mode !== 'write' && (
            <div className="max-h-[440px] overflow-y-auto rounded-[10px] border border-separator bg-canvas px-4 py-2">
              <Markdown text={c.text} />
            </div>
          )}
        </div>
      </FormSection>
      <FormSection flush title="What is captured" description="Each item is shown to participants as a separate opt-in.">
        <Group className="ring-0">
          <Row label="Store voice recordings" description="The microphone is always needed for voice moderation. Turn this off to keep transcripts only."><Switch checked={c.storeAudio} onChange={(v) => set({ storeAudio: v })} label="Store voice recordings" /></Row>
          <Row label="Record session replay" description="DOM replay of the app. All inputs are masked."><Switch checked={c.recordScreen} onChange={(v) => set({ recordScreen: v })} label="Record session replay" /></Row>
          <Row label="Offer webcam eye tracking" description="Optional for the participant. Processed on device; only gaze points are stored."><Switch checked={c.offerEyeTracking} onChange={(v) => set({ offerEyeTracking: v })} label="Offer eye tracking" /></Row>
          <Row label="Require 18+ confirmation"><Switch checked={c.ageGate} onChange={(v) => set({ ageGate: v })} label="Require 18+" /></Row>
          <Row label="Consent version" description="Stored with every consent record. Change it when you edit the text."><Input value={c.version} maxLength={50} aria-label="Consent version" onChange={(e) => set({ version: e.target.value })} className="h-8 w-24 text-right" /></Row>
        </Group>
      </FormSection>
    </div>
  );
}
