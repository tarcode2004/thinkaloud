// Pre- and post-session screens: landing, consent, device check, done, withdrawn, error.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Headphones, Volume2 } from 'lucide-react';
import type { PublicLinkInfo } from '@thinkaloud/shared';
import { safeMarkdown } from '../lib/markdown.ts';
import { Button, cn, Spinner } from '../ui/index.tsx';
import { LevelMeter, playChime } from './media.ts';

const ICON = { strokeWidth: 1.75 } as const;

export function Shell({ children, preview, wide }: { children: ReactNode; preview?: boolean; wide?: boolean }) {
  return (
    <div className="min-h-full bg-canvas">
      {preview && (
        <div className="flex h-7 items-center justify-center gap-2 bg-label text-[12px] font-medium text-white/90" data-testid="preview-banner">
          <span className="size-1.5 rounded-full bg-sys-orange" /> Preview — data excluded from results
        </div>
      )}
      <div className={cn('mx-auto px-5 pb-16 pt-12 sm:pt-20 [animation:ta-sheet_.45s_cubic-bezier(.32,.72,0,1)]', wide ? 'max-w-[720px]' : 'max-w-[600px]')}>{children}</div>
    </div>
  );
}

export function Landing({ info, onStart }: { info: PublicLinkInfo; onStart: () => void }) {
  return (
    <div data-testid="landing">
      <p className="text-[15px] font-medium text-secondary">{info.studyName}</p>
      <h1 className="mt-2 text-[40px] font-bold leading-[1.08] tracking-[-0.028em] text-label sm:text-[48px]">{info.title}</h1>
      <p className="mt-5 max-w-[520px] text-[19px] leading-relaxed text-secondary">
        {info.moderated
          ? 'You’ll try out a website while a researcher is with you and asks a few questions. There are no right or wrong answers — we’re testing the product, not you.'
          : 'You’ll try out a website while an AI moderator asks you a few questions by voice. There are no right or wrong answers — we’re testing the product, not you.'}
      </p>
      <dl className="mt-10 overflow-hidden rounded-[18px] bg-surface">
        <Row label="Time">About {info.estimatedMinutes} minutes</Row>
        <Row label="You’ll need">{info.moderated ? 'A computer with a microphone' : info.requirements?.desktopOnly ? 'A computer with a mouse or trackpad, and a microphone' : 'A microphone, ideally headphones'}</Row>
        <Row label="Moderator">{info.moderated ? 'A researcher, with you during the session' : 'An AI voice — you can type instead'}</Row>
      </dl>
      <div className="mt-10 flex items-center gap-4">
        <Button size="lg" onClick={onStart} data-testid="get-started">
          Get started
        </Button>
        <span className="text-[13px] text-tertiary">You can stop at any time.</span>
      </div>
    </div>
  );
}

/**
 * Asked before consent when the study assigns its version from the participant's own ranking:
 * they pick the options in order, first = the one that fits the question best.
 */
export function RankOptions({ prompt, options, onDone, onBack }: { prompt: string; options: { id: string; label: string }[]; onDone: (ranking: string[]) => void; onBack: () => void }) {
  const [order, setOrder] = useState<string[]>([]);
  const complete = order.length === options.length;
  const ordinal = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];
  const toggle = (id: string) => setOrder((o) => (o.includes(id) ? o.filter((x) => x !== id) : [...o, id]));
  return (
    <div data-testid="rank">
      <h1 className="text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">One quick question first</h1>
      <p className="mt-4 max-w-[520px] text-[19px] leading-relaxed text-secondary">{prompt}</p>
      <p className="mt-2 text-[15px] text-tertiary" aria-live="polite">
        {complete ? 'Thanks. Select an option again to change your order.' : `Select the ${ordinal[order.length] ?? 'next'} one${order.length === 0 ? ' — the one you know best' : ''}.`}
      </p>
      <ul className="mt-6 overflow-hidden rounded-[18px] bg-surface">
        {options.map((o) => {
          const pos = order.indexOf(o.id);
          return (
            <li key={o.id} className="border-b border-separator last:border-0">
              <button
                type="button"
                onClick={() => toggle(o.id)}
                aria-pressed={pos >= 0}
                aria-label={pos >= 0 ? `${o.label}, ranked ${ordinal[pos]}. Select to remove.` : `${o.label}, not ranked yet`}
                data-testid={`rank-option-${o.id}`}
                className="flex min-h-[56px] w-full items-center gap-4 px-5 py-3.5 text-left transition-colors hover:bg-black/[0.03] focus-visible:bg-black/[0.03] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-brand-500/25"
              >
                <span
                  className={cn(
                    'flex size-8 shrink-0 items-center justify-center rounded-full text-[15px] font-semibold tabular-nums transition-colors',
                    pos >= 0 ? 'bg-brand-500 text-white' : 'border border-separator text-transparent',
                  )}
                  aria-hidden
                >
                  {pos >= 0 ? pos + 1 : '0'}
                </span>
                <span className="text-[17px] text-label">{o.label}</span>
                {pos >= 0 && <span className="ml-auto text-[13px] text-tertiary">{pos === 0 ? 'Know best' : pos === options.length - 1 ? 'Know least' : ''}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      <div className="mt-10 flex items-center gap-4">
        <Button size="lg" disabled={!complete} onClick={() => onDone(order)} data-testid="rank-continue">
          Continue
        </Button>
        <button type="button" className="text-[15px] text-secondary hover:underline" onClick={onBack}>
          Back
        </button>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-6 border-b border-separator px-5 py-3.5 last:border-0">
      <dt className="text-[15px] text-secondary">{label}</dt>
      <dd className="text-right text-[15px] text-label">{children}</dd>
    </div>
  );
}

const REASONS: Record<string, string> = {
  closed: 'This study has closed.',
  paused: 'This study is paused at the moment. Please try again later.',
  full: 'This study has reached the number of participants it needs.',
  expired: 'This link has expired.',
  draft: 'This study hasn’t started yet.',
  inactive: 'This link is no longer active.',
  unavailable: 'This study isn’t accepting participants right now.',
};

export function Unavailable({ info }: { info: PublicLinkInfo | null }) {
  return (
    <div data-testid="unavailable">
      {info && <p className="text-[15px] font-medium text-secondary">{info.studyName}</p>}
      <h1 className="mt-2 text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">{info ? 'This study isn’t available' : 'Link not found'}</h1>
      <p className="mt-4 text-[17px] leading-relaxed text-secondary">
        {info ? REASONS[info.unavailableReason ?? 'inactive'] ?? REASONS.inactive : 'Please check that you copied the whole link.'} Thank you for your interest.
      </p>
    </div>
  );
}

/**
 * Desktop-only study opened on a phone or tablet. Shown instead of the landing page, before consent:
 * nothing has been stored and no session exists. One thing to do — take the link to a computer.
 */
export function DesktopRequired({ info }: { info: PublicLinkInfo | null }) {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const link = typeof window !== 'undefined' ? window.location.href : '';
  const copy = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(link);
      ok = true;
    } catch {
      // No clipboard permission (older browsers, in-app web views): the classic selection copy.
      try {
        const ta = document.createElement('textarea');
        ta.value = link;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch {
        ok = false;
      }
    }
    setCopied(ok ? 'copied' : 'failed');
  };
  return (
    <div data-testid="desktop-required">
      {info && <p className="text-[15px] font-medium text-secondary">{info.studyName}</p>}
      <h1 className="mt-2 text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">Continue on a computer</h1>
      <p className="mt-4 max-w-[480px] text-[17px] leading-relaxed text-secondary">This study needs a desktop or laptop computer with a mouse or trackpad. Open this link there to take part.</p>
      <div className="mt-8 flex flex-wrap items-center gap-4">
        <Button size="lg" onClick={() => void copy()} data-testid="copy-study-link">
          {copied === 'copied' ? 'Link copied' : 'Copy link'}
        </Button>
        <span className="text-[13px] text-tertiary" role="status" aria-live="polite">
          {copied === 'copied' ? 'Paste it into a message to yourself.' : copied === 'failed' ? 'Couldn’t copy — use your browser’s share menu instead.' : ''}
        </span>
      </div>
    </div>
  );
}

/** Owner preview of a desktop-only study on a phone / tablet: participants would be stopped here; the owner may look anyway. */
export function DesktopPreviewNote({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="mb-8 flex items-start gap-3 rounded-[14px] bg-surface px-4 py-3" role="status" data-testid="desktop-preview-note">
      <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-sys-orange" aria-hidden />
      <p className="min-w-0 flex-1 text-[14px] leading-snug text-secondary">
        <span className="font-medium text-label">This study is desktop only.</span> On this device participants are asked to switch to a computer and can’t start. You can still preview it here.
      </p>
      <button type="button" onClick={onDismiss} className="shrink-0 text-[14px] font-medium text-brand-500 hover:underline" data-testid="desktop-preview-dismiss">
        Dismiss
      </button>
    </div>
  );
}

export interface ConsentChoice {
  voice: boolean;
  screen: boolean;
  eyeTracking: boolean;
  ageConfirmed: boolean;
}

export function Consent({ info, onAccept, busy, error }: { info: PublicLinkInfo; onAccept: (c: ConsentChoice) => void; busy: boolean; error?: string | null }) {
  const c = info.consent;
  const [voice, setVoice] = useState(true);
  const [screen, setScreen] = useState(c.recordScreen);
  const [eye, setEye] = useState(false);
  const [age, setAge] = useState(false);
  // The consent text is written by the researcher: raw HTML in it is shown as text, never run in the participant's page.
  const html = useMemo(() => safeMarkdown(c.text || ''), [c.text]);
  const ok = !c.ageGate || age;
  return (
    <div data-testid="consent">
      <h1 className="text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">Before we start</h1>
      <div className="prose-ta mt-6 rounded-[18px] bg-surface px-6 py-5 text-[15px] leading-relaxed text-label [&_h2:first-child]:hidden" dangerouslySetInnerHTML={{ __html: html }} />

      <h2 className="mb-2 ml-5 mt-10 text-[13px] text-secondary">Your choices</h2>
      <div className="overflow-hidden rounded-[18px] bg-surface">
        <SwitchRow checked={voice} onChange={setVoice} label={info.moderated ? 'Record what is said during the session' : 'Talk with the moderator using my microphone'} detail={info.moderated ? `What you and the researcher say is ${c.storeAudio ? 'recorded and ' : ''}transcribed.` : `Your voice is ${c.storeAudio ? 'recorded and ' : ''}transcribed. Turn this off to type instead.`} testId="opt-voice" />
        {c.recordScreen && <SwitchRow checked={screen} onChange={setScreen} label="Record my activity on the website" detail="Clicks, scrolling and pages visited. Text you type is masked." testId="opt-screen" />}
        {c.offerEyeTracking && <SwitchRow checked={eye} onChange={setEye} label="Use my webcam to estimate where I look" detail="Optional. Processed on your device — no video is stored." testId="opt-eye" />}
        {c.ageGate && <SwitchRow checked={age} onChange={setAge} label="I am 18 years or older" testId="opt-age" />}
      </div>
      <p className="mx-5 mt-2 text-[13px] leading-relaxed text-tertiary">{info.moderated ? 'A researcher runs this session. Speech is transcribed automatically on the study’s own server.' : 'The moderator is an AI. Voice is processed by OpenAI to run the conversation.'} Consent version {c.version}.</p>

      <div role="alert">{error && <p className="mt-6 text-[14px] text-sys-red">{error}</p>}</div>
      <div className="mt-8 flex items-center gap-4">
        <Button size="lg" disabled={!ok} loading={busy} onClick={() => onAccept({ voice, screen, eyeTracking: eye, ageConfirmed: age })} data-testid="accept-consent">
          I agree, continue
        </Button>
        {!ok && <span className="text-[13px] text-tertiary">Please confirm your age to continue.</span>}
      </div>
    </div>
  );
}

export function SwitchRow({ checked, onChange, label, detail, testId }: { checked: boolean; onChange: (v: boolean) => void; label: string; detail?: string; testId?: string }) {
  return (
    <label className="flex cursor-pointer items-center gap-4 border-b border-separator px-5 py-3.5 last:border-0">
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] text-label">{label}</span>
        {detail && <span className="mt-0.5 block text-[13px] leading-snug text-secondary">{detail}</span>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        data-testid={testId}
        onClick={() => onChange(!checked)}
        className={cn('relative h-[31px] w-[51px] shrink-0 rounded-full transition-colors duration-200 ease-apple', checked ? 'bg-sys-green' : 'bg-black/[0.09]')}
      >
        <span className={cn('absolute left-0 top-[2px] size-[27px] rounded-full bg-white shadow-[0_3px_8px_rgba(0,0,0,.15),0_1px_1px_rgba(0,0,0,.06)] transition-transform duration-200 ease-apple', checked ? 'translate-x-[22px]' : 'translate-x-[2px]')} />
      </button>
    </label>
  );
}

// ── Device check ─────────────────────────────────────────────────────────────

export interface DeviceResult {
  mic: MediaStream | null;
}

type Check = 'pending' | 'ok' | 'fail';

/** After "We can hear you": let them stop talking, then listen to the room. */
const AMBIENT_SETTLE_MS = 700;
const AMBIENT_WINDOW_MS = 2500;

/** Is the room noisy? `levels`: instantaneous mic levels (LevelMeter.raw, 0..1) over the quiet window. */
export function isNoisy(levels: number[]): boolean {
  if (levels.length < 20) return false;
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.25)];
  const loudShare = levels.filter((l) => l > 0.06).length / levels.length;
  return floor > 0.04 || loudShare >= 0.35;
}

export function DeviceCheck({ wantVoice, allowTextFallback, moderated = false, onDone }: { wantVoice: boolean; allowTextFallback: boolean; moderated?: boolean; onDone: (r: DeviceResult) => void }) {
  const [micState, setMicState] = useState<Check>(wantVoice ? 'pending' : 'fail');
  const [micErr, setMicErr] = useState<string | null>(null);
  const [heard, setHeard] = useState(false);
  /** Background noise, measured for ~2.5 s right after the microphone test (never blocks Continue). */
  const [ambient, setAmbient] = useState<'idle' | 'measuring' | 'quiet' | 'noisy'>('idle');
  const [ambientRun, setAmbientRun] = useState(0);
  const [speaker, setSpeaker] = useState<'idle' | 'playing' | 'played' | 'confirmed'>('idle');
  const stream = useRef<MediaStream | null>(null);
  /** The stream was passed on to the session (which stops it at the end); otherwise this screen releases the microphone. */
  const handedOver = useRef(false);
  const alive = useRef(true);
  const requesting = useRef(false);
  const bar = useRef<HTMLDivElement>(null);
  const support = useMemo(
    () => ({
      webrtc: typeof RTCPeerConnection !== 'undefined',
      media: Boolean(navigator.mediaDevices?.getUserMedia),
      recorder: typeof MediaRecorder !== 'undefined',
    }),
    [],
  );
  const browserOk = support.webrtc && support.media;

  const requestMic = async () => {
    // One request at a time (React's dev double-mount would otherwise open the microphone twice).
    if (requesting.current) return;
    requesting.current = true;
    setMicErr(null);
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (!alive.current) return s.getTracks().forEach((t) => t.stop()); // the screen is gone
      stream.current = s;
      setMicState('ok');
    } catch (e) {
      setMicState('fail');
      const name = (e as Error).name;
      setMicErr(name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it in your browser’s address bar, then try again.' : name === 'NotFoundError' ? 'No microphone was found.' : 'The microphone could not be started.');
    } finally {
      requesting.current = false;
    }
  };

  useEffect(() => {
    alive.current = true;
    if (wantVoice && browserOk) void requestMic();
    // Leaving this screen any other way than "Continue" must not leave the microphone on.
    return () => {
      alive.current = false;
      if (handedOver.current) return;
      stream.current?.getTracks().forEach((t) => t.stop());
      stream.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live level meter.
  useEffect(() => {
    if (micState !== 'ok' || !stream.current) return;
    const m = new LevelMeter(stream.current);
    let raf = 0;
    let loud = 0;
    // Ambient check: once we have heard them (or on "Check again"), they are asked to stay quiet and the
    // room is sampled for ~2.5 s. Speech has gaps, a noisy room does not: the lower quartile of the level
    // is the noise floor; a room where a third of the time is loud has other people talking.
    let from = ambientRun > 0 ? performance.now() : 0;
    let settled = false;
    const samples: number[] = [];
    const loop = () => {
      const l = m.read();
      if (bar.current) bar.current.style.transform = `scaleX(${Math.max(0.02, Math.min(1, l * 1.4))})`;
      if (l > 0.08) loud++;
      const now = performance.now();
      if (loud > 8 && !from) {
        setHeard(true);
        setAmbient('measuring');
        from = now;
      }
      if (from && !settled) {
        const dt = now - from;
        if (dt > AMBIENT_SETTLE_MS && dt <= AMBIENT_SETTLE_MS + AMBIENT_WINDOW_MS) samples.push(m.raw());
        else if (dt > AMBIENT_SETTLE_MS + AMBIENT_WINDOW_MS) {
          settled = true;
          setAmbient(isNoisy(samples) ? 'noisy' : 'quiet');
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      m.dispose();
    };
  }, [micState, ambientRun]);

  const checkRoomAgain = () => {
    setAmbient('measuring');
    setAmbientRun((n) => n + 1);
  };

  const testSpeaker = async () => {
    setSpeaker('playing');
    await playChime();
    setSpeaker('played');
  };

  const canVoice = micState === 'ok';
  const canContinue = browserOk && (canVoice || allowTextFallback);

  return (
    <div data-testid="device-check">
      <h1 className="text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">{moderated ? 'Check your microphone' : 'Check your audio'}</h1>
      <p className="mt-3 text-[17px] leading-relaxed text-secondary">{moderated ? 'A quick check that the session can be recorded.' : 'A quick check so the moderator can hear you and you can hear them.'}</p>

      <div className="mt-8 overflow-hidden rounded-[18px] bg-surface">
        {wantVoice && (
          <div className="border-b border-separator px-5 py-4">
            <div className="flex items-center gap-3">
              <StatusDot s={micState === 'ok' ? (heard ? 'ok' : 'pending') : micState} />
              <div className="min-w-0 flex-1">
                <p className="text-[15px] text-label">Microphone</p>
                <p className="text-[13px] text-secondary" role="status">{micState === 'ok' ? (heard ? (ambient === 'measuring' ? 'We can hear you. Now stay quiet for a moment — checking the room…' : 'We can hear you.') : 'Say a few words to test it.') : micState === 'pending' ? 'Waiting for permission…' : micErr ?? 'Not available.'}</p>
              </div>
              {micState === 'fail' && (
                <Button size="sm" variant="secondary" onClick={requestMic}>
                  Try again
                </Button>
              )}
            </div>
            {micState === 'ok' && (
              <div className="ml-7 mt-3 h-1.5 overflow-hidden rounded-full bg-fill" data-testid="mic-meter">
                <div ref={bar} className={cn('h-full origin-left rounded-full transition-colors', heard ? 'bg-sys-green' : 'bg-brand-500')} style={{ transform: 'scaleX(0.02)' }} />
              </div>
            )}
          </div>
        )}
        <div className={cn('flex items-center gap-3 border-b border-separator px-5 py-4', moderated && 'hidden')}>
          <StatusDot s={speaker === 'confirmed' ? 'ok' : 'pending'} />
          <div className="min-w-0 flex-1">
            <p className="text-[15px] text-label">Speakers</p>
            <p className="text-[13px] text-secondary">{speaker === 'played' ? 'Did you hear a short chime?' : speaker === 'confirmed' ? 'Sound works.' : 'Play a short sound.'}</p>
          </div>
          {speaker === 'played' ? (
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" onClick={testSpeaker}>
                Play again
              </Button>
              <Button size="sm" onClick={() => setSpeaker('confirmed')} data-testid="heard-chime">
                I heard it
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="secondary" icon={<Volume2 className="size-4" {...ICON} />} loading={speaker === 'playing'} onClick={testSpeaker} data-testid="play-chime">
              Play
            </Button>
          )}
        </div>
        <div className="flex items-center gap-3 px-5 py-4">
          <StatusDot s={browserOk ? 'ok' : 'fail'} />
          <div className="min-w-0 flex-1">
            <p className="text-[15px] text-label">Browser</p>
            <p className="text-[13px] text-secondary">{browserOk ? 'Your browser is supported.' : 'Please open this link in a recent version of Chrome, Edge, Safari or Firefox.'}</p>
          </div>
        </div>
      </div>

      {wantVoice && ambient === 'noisy' && (
        <p className="mx-5 mt-3 flex items-start gap-2.5 text-[13px] leading-snug text-secondary [animation:ta-fade_.3s_ease]" role="status" data-testid="noise-warning">
          <span className="mt-[5px] size-2 shrink-0 rounded-full bg-sys-orange" aria-hidden />
          <span>
            It sounds noisy where you are. If you can, move somewhere quieter — other voices can be mistaken for yours.{allowTextFallback ? ' You can also type your answers.' : ''}{' '}
            <button type="button" className="font-medium text-brand-500 hover:underline" onClick={checkRoomAgain} data-testid="noise-recheck">
              Check again
            </button>
          </span>
        </p>
      )}
      <p className="mx-5 mt-3 flex items-start gap-2 text-[13px] leading-snug text-tertiary" data-testid="quiet-place-tip">
        <Headphones className="mt-px size-4 shrink-0" {...ICON} /> {moderated ? 'A quiet room gives the best recording.' : 'This works best in a quiet place without other people talking nearby — the moderator listens for your voice. Headphones help too: they keep the moderator’s voice out of your microphone.'}
      </p>

      <div className="mt-10 flex flex-wrap items-center gap-3">
        <Button
          size="lg"
          disabled={!canContinue}
          onClick={() => {
            handedOver.current = canVoice;
            onDone({ mic: canVoice ? stream.current : null });
          }}
          data-testid="device-continue"
        >
          {canVoice || !wantVoice ? 'Continue' : 'Continue by typing'}
        </Button>
        {!canContinue && wantVoice && <span className="text-[13px] text-tertiary">This study needs a working microphone.</span>}
      </div>
    </div>
  );
}

function StatusDot({ s }: { s: Check }) {
  if (s === 'ok')
    return (
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-sys-green text-white">
        <Check className="size-2.5" strokeWidth={3} />
      </span>
    );
  return <span className={cn('size-4 shrink-0 rounded-full border-[1.5px]', s === 'fail' ? 'border-sys-red bg-sys-red/10' : 'border-black/15')} />;
}

// ── Terminal screens ─────────────────────────────────────────────────────────

export function Done({ redirectUrl }: { redirectUrl: string | null }) {
  const [left, setLeft] = useState(5);
  useEffect(() => {
    if (!redirectUrl) return;
    const id = setInterval(() => setLeft((l) => l - 1), 1000);
    return () => clearInterval(id);
  }, [redirectUrl]);
  useEffect(() => {
    if (redirectUrl && left <= 0) window.location.href = redirectUrl;
  }, [left, redirectUrl]);
  return (
    <div data-testid="done">
      <span className="flex size-12 items-center justify-center rounded-full bg-sys-green text-white">
        <Check className="size-6" strokeWidth={2.5} />
      </span>
      <h1 className="mt-6 text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">Thank you</h1>
      <p className="mt-3 text-[17px] leading-relaxed text-secondary">Your session is complete and your responses have been saved. Your feedback genuinely helps make the product better.</p>
      {redirectUrl ? (
        <p className="mt-8 text-[15px] text-secondary">
          Taking you back in {Math.max(0, left)}s…{' '}
          <a className="text-brand-500 hover:underline" href={redirectUrl}>
            Continue now
          </a>
        </p>
      ) : (
        <p className="mt-8 text-[15px] text-tertiary">You can close this window now.</p>
      )}
    </div>
  );
}

/** `onRetry`: the deletion request did not reach the server — say so honestly and let them send it again. */
export function Withdrawn({ onRetry }: { onRetry?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div data-testid="withdrawn" data-deleted={onRetry ? '0' : '1'}>
      <h1 className="text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">You’ve left the study</h1>
      {onRetry ? (
        <>
          <p className="mt-3 text-[17px] leading-relaxed text-secondary" role="alert">
            Recording has stopped, but we couldn’t reach the server to delete what was recorded so far. Check your connection and try again.
          </p>
          <Button
            size="lg"
            className="mt-8"
            loading={busy}
            onClick={() => {
              setBusy(true);
              void onRetry().finally(() => setBusy(false));
            }}
            data-testid="retry-withdraw"
          >
            Delete my data
          </Button>
        </>
      ) : (
        <p className="mt-3 text-[17px] leading-relaxed text-secondary">Everything recorded in this session has been deleted. Thanks for your time — you can close this window.</p>
      )}
    </div>
  );
}

/**
 * Shown after a reload / reopened tab while a session is still running: one press continues it at the
 * step the participant was on (the press is the user gesture the microphone and audio need).
 */
export function Resume({ title, busy, error, onContinue, onStartOver }: { title: string; busy: boolean; error: string | null; onContinue: () => void; onStartOver: () => void }) {
  return (
    <div data-testid="resume">
      {title && <p className="text-[15px] font-medium text-secondary">{title}</p>}
      <h1 className="mt-2 text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">Welcome back</h1>
      <p className="mt-3 text-[17px] leading-relaxed text-secondary">Your session is still open and your progress is saved. Continue to pick up where you left off.</p>
      {error && (
        <p className="mt-5 text-[15px] text-sys-red" role="alert">
          {error}
        </p>
      )}
      <div className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-3">
        <Button size="lg" loading={busy} onClick={onContinue} data-testid="resume-continue">
          Continue your session
        </Button>
        <button type="button" className="text-[13px] text-tertiary hover:text-secondary hover:underline" disabled={busy} onClick={onStartOver} data-testid="resume-start-over">
          Not your session? Start a new one
        </button>
      </div>
    </div>
  );
}

export function ErrorScreen({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div data-testid="error">
      <h1 className="text-[34px] font-bold leading-tight tracking-[-0.022em] text-label">Something went wrong</h1>
      <p className="mt-3 text-[17px] leading-relaxed text-secondary">{message}</p>
      {onRetry && (
        <Button size="lg" className="mt-8" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Loading({ label }: { label?: string }) {
  return (
    <div className="flex min-h-[40vh] flex-col items-center justify-center gap-3">
      <Spinner className="size-6 text-tertiary" />
      {label && <p className="text-[13px] text-tertiary">{label}</p>}
    </div>
  );
}
