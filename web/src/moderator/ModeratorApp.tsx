import { useState } from 'react';
import { Link, Route, Routes, useParams } from 'react-router';
import { Check, ChevronRight, Copy } from 'lucide-react';
import type { ModeratorSessionSummary } from '@thinkaloud/shared';
import { Badge, cn, FullPageSpinner } from '../ui/index.tsx';
import { copyText, isEnded, modApi, usePageMeta, usePoll } from './lib.ts';
import { SessionConsole } from './SessionConsole.tsx';

/** /m/<token>: the moderator console of one study, for whoever has the secret link (no sign-in). */
export default function ModeratorApp() {
  const { token = '' } = useParams();
  return (
    <div className="min-h-dvh bg-canvas text-label">
      <Routes>
        <Route index element={<SessionList token={token} />} />
        <Route path="s/:sid" element={<ConsoleRoute token={token} />} />
        <Route path="*" element={<SessionList token={token} />} />
      </Routes>
    </div>
  );
}

function ConsoleRoute({ token }: { token: string }) {
  const { sid = '' } = useParams();
  return <SessionConsole key={sid} token={token} sid={sid} />;
}

export function LinkGone() {
  usePageMeta('Moderator');
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center px-6 text-center">
      <h1 className="text-[22px] font-semibold tracking-[-0.015em]">This moderator link no longer works</h1>
      <p className="mt-2 text-[15px] leading-relaxed text-secondary">It may have been reset or turned off. Ask the study owner for the current link.</p>
    </div>
  );
}

function SessionList({ token }: { token: string }) {
  const { data, failing, gone } = usePoll(() => modApi.overview(token), 3000, token);
  usePageMeta(data ? `Moderator — ${data.studyName}` : 'Moderator');
  if (gone) return <LinkGone />;
  if (!data) return failing ? <Offline /> : <FullPageSpinner />;

  const sessions = [...data.sessions].sort((a, b) => Number(b.live && !isEnded(b)) - Number(a.live && !isEnded(a)) || Number(isEnded(a)) - Number(isEnded(b)) || b.createdAt - a.createdAt);
  const open = sessions.filter((s) => !isEnded(s));
  const ended = sessions.filter(isEnded);

  return (
    <div className="mx-auto max-w-[720px] px-4 pb-16 pt-8 sm:px-6 sm:pt-12" data-testid="mod-list">
      <div className="flex items-center gap-3 text-[13px] text-secondary">
        <span>Moderator console</span>
        {failing && <span className="text-tertiary" role="status">Reconnecting…</span>}
      </div>
      <h1 className="mt-1 text-[28px] font-bold leading-tight tracking-[-0.022em] sm:text-[34px]">{data.studyName}</h1>

      <section className="mt-8">
        <h2 className="text-[17px] font-semibold tracking-[-0.01em]">Participant link</h2>
        <p className="mt-1 text-[14px] leading-relaxed text-secondary">Open this on the participant's computer. The session shows up below as soon as they start.</p>
        {data.participantLinks.length === 0 ? (
          <div className="mt-3 rounded-[18px] bg-surface px-5 py-4 text-[14px] leading-relaxed text-secondary ring-1 ring-black/[0.04]">
            This study has no moderated participant link yet. The study owner can add one under Recruit: choose “A person” under “Who moderates”.
          </div>
        ) : (
          <div className="mt-3 overflow-hidden rounded-[18px] bg-surface ring-1 ring-black/[0.04]">
            {data.participantLinks.map((l, i) => <ParticipantLink key={l.url} name={l.name} url={l.url} first={i === 0} />)}
          </div>
        )}
      </section>

      <section className="mt-10">
        <h2 className="text-[17px] font-semibold tracking-[-0.01em]">Sessions</h2>
        {sessions.length === 0 ? (
          <div className="mt-3 rounded-[18px] bg-surface px-6 py-10 text-center ring-1 ring-black/[0.04]">
            <div className="text-[17px] font-semibold tracking-[-0.01em]">No sessions yet</div>
            <p className="mx-auto mt-1.5 max-w-sm text-[14px] leading-relaxed text-secondary">
              Open the participant link on the participant's computer and let them start. Their session appears here within a few seconds. Tap it to run it from this device.
            </p>
          </div>
        ) : (
          <>
            {open.length > 0 && (
              <div className="mt-3 overflow-hidden rounded-[18px] bg-surface ring-1 ring-black/[0.04]">
                {open.map((s, i) => <SessionRow key={s.id} s={s} first={i === 0} />)}
              </div>
            )}
            {ended.length > 0 && (
              <>
                <h3 className="mt-6 text-[13px] font-medium text-secondary">Ended</h3>
                <div className="mt-2 overflow-hidden rounded-[18px] bg-surface ring-1 ring-black/[0.04]">
                  {ended.map((s, i) => <SessionRow key={s.id} s={s} first={i === 0} />)}
                </div>
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function Offline() {
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center px-6 text-center">
      <h1 className="text-[22px] font-semibold tracking-[-0.015em]">Can't reach the server</h1>
      <p className="mt-2 text-[15px] leading-relaxed text-secondary">Check your connection. This page keeps trying.</p>
    </div>
  );
}

function ParticipantLink({ name, url, first }: { name: string; url: string; first: boolean }) {
  const [copied, setCopied] = useState(false);
  const onCopy = () => {
    void copyText(url);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button type="button" onClick={onCopy} className={cn('flex min-h-[60px] w-full items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-black/[0.02] active:bg-black/[0.04]', !first && 'border-t border-separator')} aria-label={`Copy link ${name}`}>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-medium">{name}</span>
        <span className="block truncate font-mono text-[12px] text-secondary">{url}</span>
      </span>
      <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-[14px] font-medium', copied ? 'text-[#248a3d]' : 'text-brand-500')}>
        {copied ? <Check className="size-4" strokeWidth={1.75} /> : <Copy className="size-4" strokeWidth={1.75} />}
        {copied ? 'Copied' : 'Copy'}
      </span>
    </button>
  );
}

function SessionRow({ s, first }: { s: ModeratorSessionSummary; first: boolean }) {
  const ended = isEnded(s);
  const live = s.live && !ended;
  const started = s.startedAt ?? s.createdAt;
  return (
    <Link to={`s/${encodeURIComponent(s.id)}`} className={cn('flex min-h-[64px] items-center gap-3 px-5 py-3 transition-colors hover:bg-black/[0.02] active:bg-black/[0.04]', !first && 'border-t border-separator')} data-testid="mod-session-row" data-live={live}>
      <span className={cn('size-2.5 shrink-0 rounded-full', live ? 'bg-sys-green' : ended ? 'bg-black/15' : 'bg-sys-orange')} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-[16px] font-medium tabular-nums">{s.participantCode}</span>
          <span className={cn('text-[13px]', live ? 'font-medium text-[#248a3d]' : 'text-secondary')}>{live ? 'Live' : ended ? endedLabel(s) : 'Not connected'}</span>
          {s.preview && <Badge>Preview</Badge>}
          {!s.moderated && <Badge>AI-moderated</Badge>}
        </span>
        <span className="mt-0.5 block truncate text-[13px] text-secondary">
          {[s.variantName && `Variant ${s.variantName}`, !ended && s.stepTitle, startedLabel(started)].filter(Boolean).join(' · ')}
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-tertiary" strokeWidth={1.75} />
    </Link>
  );
}

function endedLabel(s: ModeratorSessionSummary) {
  return s.status === 'completed' ? 'Completed' : s.status === 'withdrawn' ? 'Withdrawn' : s.status === 'abandoned' ? 'Left early' : 'Ended';
}

function startedLabel(at: number) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? `Started ${time}` : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}
