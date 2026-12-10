// Participant runtime at /s/:token — flow: landing → consent → device check →
// (eye-tracking calibration) → session → done | withdrawn | error.
// A reload or reopened tab while a session is running goes loading → resume ("Continue your session")
// → (calibration) → the SAME session at the step the participant was on (resumeStore.ts).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import type { ConsentRecord, DeviceInfo, PublicLinkInfo, ResumeSessionResponse, StartSessionResponse } from '@thinkaloud/shared';
import { ApiError } from '../lib/api.ts';
import { pApi } from './api.ts';
import { audioContext } from './media.ts';
import { clearStoredEvents, uploadStoredEvents } from './eventQueue.ts';
import { SessionRunner, type RunnerResume } from './runner.ts';
import { clearStoredSession, loadStoredSession, saveStoredSession, type StoredSession } from './resumeStore.ts';
import { SessionView } from './SessionView.tsx';
import { Calibration, type CalibrationResult, type CalibrationSkip } from './Calibration.tsx';
import type { EyeTracker } from './eyetracking.ts';
import { ConsentFormScreen, Declined, UnderAge, type ConsentSubmission } from './ConsentForm.tsx';
import { Consent, DesktopPreviewNote, DesktopRequired, DeviceCheck, Done, ErrorScreen, Landing, RankOptions, Loading, Resume, Shell, Unavailable, Withdrawn, type ConsentChoice, type DeviceResult } from './screens.tsx';
import { inputCapabilities, isDesktopLike } from './deviceKind.ts';

type Phase = 'loading' | 'landing' | 'rank' | 'resume' | 'unavailable' | 'desktop' | 'consent' | 'declined' | 'underage' | 'device' | 'calibrate' | 'session' | 'done' | 'withdrawn' | 'error';

/**
 * Hold a Web Lock for the session while this tab runs it. Resolves false when another tab already
 * holds it. Browsers without the Locks API (or insecure contexts) just proceed.
 */
function lockSession(sessionId: string, unlock: { current: (() => void) | null }): Promise<boolean> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request) return Promise.resolve(true);
  unlock.current?.();
  return new Promise<boolean>((resolve) => {
    locks
      .request(`ta-session-${sessionId}`, { ifAvailable: true }, (lock) => {
        resolve(Boolean(lock));
        if (!lock) return undefined;
        return new Promise<void>((release) => {
          unlock.current = () => {
            unlock.current = null;
            release();
          };
        });
      })
      .catch(() => resolve(true));
  });
}

function deviceInfo(): DeviceInfo {
  return {
    userAgent: navigator.userAgent,
    viewportW: window.innerWidth,
    viewportH: window.innerHeight,
    screenW: window.screen.width,
    screenH: window.screen.height,
    dpr: window.devicePixelRatio || 1,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    language: navigator.language,
    ...inputCapabilities(),
  };
}

export default function ParticipantApp() {
  const { token = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const preview = params.get('preview') === '1';
  const variantId = params.get('variant') ?? undefined;
  const [phase, setPhase] = useState<Phase>('loading');
  const [info, setInfo] = useState<PublicLinkInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [consentErr, setConsentErr] = useState<string | null>(null);
  const [fieldErrs, setFieldErrs] = useState<Record<string, string> | null>(null);
  const [start, setStart] = useState<StartSessionResponse | null>(null);
  const [consent, setConsent] = useState<ConsentRecord | null>(null);
  const [runner, setRunner] = useState<SessionRunner | null>(null);
  const [redirectUrl, setRedirectUrl] = useState<string | null>(null);
  /** The server confirmed the deletion after "Stop & withdraw". */
  const [deleted, setDeleted] = useState(true);
  const device = useRef<DeviceResult | null>(null);
  const eye = useRef<EyeTracker | null>(null);
  const calibration = useRef<CalibrationResult | null>(null);
  /** Eye tracking was agreed to but is not used (poor calibration, skipped, unavailable). */
  const eyeDisabled = useRef<CalibrationSkip | null>(null);
  const audioEl = useRef<HTMLAudioElement>(null);
  /** A running session of this link found in this browser, as the server reports it (`at`: performance.now of that answer). */
  const resuming = useRef<{ res: ResumeSessionResponse; stored: StoredSession; at: number } | null>(null);
  const [resumeErr, setResumeErr] = useState<string | null>(null);
  /** The participant's answer to the study's assignment question (variant ids, first = ranked highest). */
  const ranking = useRef<string[] | null>(null);
  /** Owner preview of a desktop-only study on a phone / tablet: a warning instead of the block. */
  const [desktopNote, setDesktopNote] = useState(false);
  /** Releases the "this session is open in this tab" lock. */
  const unlock = useRef<(() => void) | null>(null);

  const load = useCallback(async () => {
    setPhase('loading');
    // A session this browser already started (reload, reopened tab): continue it instead of starting
    // another one. The server decides: ended, withdrawn and expired sessions are not resumed.
    // A personal continue link from the researcher (`?resume=`): this browser takes the session over,
    // then carries on exactly as after a reload. The token leaves the address bar either way.
    const resumeToken = preview ? null : params.get('resume');
    if (resumeToken) {
      try {
        const r = await pApi.resumeLink(resumeToken);
        if (r.linkToken === token) saveStoredSession(token, { sessionId: r.sessionId, secret: r.secret, stepIndex: -1 });
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || e.status === 429) {
          setError('We couldn’t reach the server to continue your session. Check your connection and try again.');
          setPhase('error');
          return;
        }
        /* expired, turned off, or the session has ended: fall through to whatever this browser has */
      }
      setParams((p) => { const n = new URLSearchParams(p); n.delete('resume'); return n; }, { replace: true });
    }
    const stored = preview ? null : loadStoredSession(token);
    if (stored) {
      try {
        // What the last page could not upload (it went offline) is sent first, so nothing is lost and
        // the server's record of answers and steps is complete before we ask where the session stands.
        await uploadStoredEvents({ sessionId: stored.sessionId, secret: stored.secret });
        const res = await pApi.resume({ sessionId: stored.sessionId, secret: stored.secret });
        if (!res.session.consent) throw new ApiError(409, 'This session cannot be continued');
        resuming.current = { res, stored, at: performance.now() };
        setStart({ ...res, secret: stored.secret });
        setConsent(res.session.consent);
        setResumeErr(null);
        document.title = res.protocol.title || document.title;
        setPhase('resume');
        return;
      } catch (e) {
        if (!(e instanceof ApiError) || e.status >= 500 || e.status === 429) {
          setError('We couldn’t reach the server to continue your session. Check your connection and try again.');
          setPhase('error');
          return;
        }
        clearStoredSession(token, stored.sessionId); // ended, withdrawn, expired or unknown: start normally
      }
    }
    resuming.current = null;
    try {
      const i = await pApi.link(token);
      setInfo(i);
      document.title = i.title || i.studyName;
      // Desktop-only study on a phone or tablet: stop here, before consent — no session is ever created
      // (so it never counts against the participant limit). The owner's preview only gets a warning.
      const wrongDevice = Boolean(i.requirements?.desktopOnly) && !isDesktopLike();
      setDesktopNote(wrongDevice && preview);
      setPhase(!(i.available || preview) ? 'unavailable' : wrongDevice && !preview ? 'desktop' : 'landing');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setPhase('unavailable');
      else {
        setError('We couldn’t load this study. Check your connection and try again.');
        setPhase('error');
      }
    }
  }, [token, preview]);

  useEffect(() => void load(), [load]);

  // Warn before closing the tab mid-session.
  useEffect(() => {
    if (phase !== 'session') return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [phase]);

  const accept = async (c: ConsentChoice, form?: ConsentSubmission) => {
    if (!info) return;
    setBusy(true);
    setConsentErr(null);
    setFieldErrs(null);
    audioContext(); // unlock audio on this user gesture
    const rec: ConsentRecord = {
      version: info.consentForm ? String(info.consentForm.version) : info.consent.version,
      acceptedAt: Date.now(),
      audio: c.voice,
      screen: c.screen && info.consent.recordScreen,
      eyeTracking: c.eyeTracking && info.consent.offerEyeTracking,
      ageConfirmed: c.ageConfirmed,
      ...(form ? { signature: form.signature } : {}),
    };
    const urlParams: Record<string, string> = {};
    params.forEach((v, k) => {
      if (k !== 'preview' && k !== 'variant') urlParams[k] = v;
    });
    try {
      const res = await pApi.start(token, { urlParams, device: deviceInfo(), consent: rec, ...(form ? { participantInfo: form.info } : {}), ...(preview ? { preview: true, variantId } : {}), ...(ranking.current ? { assignmentRanking: ranking.current } : {}) });
      // Remembered in this browser only (never in the URL), so a reload continues this session.
      if (!res.session.preview) saveStoredSession(token, { sessionId: res.session.id, secret: res.secret, stepIndex: -1 });
      setStart(res);
      setConsent(rec);
      setPhase('device');
    } catch (e) {
      const details = e instanceof ApiError ? (e.details as { fields?: Record<string, string>; reason?: string } | undefined) : undefined;
      if (details?.reason === 'under_age') return setPhase('underage');
      if (details?.reason === 'desktop_required') return setPhase('desktop');
      if (details?.fields) setFieldErrs(details.fields);
      setConsentErr(e instanceof ApiError ? e.message : 'Could not start the session. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const launch = useCallback(
    async (s: StartSessionResponse, c: ConsentRecord) => {
      const mic = device.current?.mic ?? null;
      const remember = !s.session.preview;
      // One tab per session: a duplicated tab would run the same session twice and mix up its data.
      if (remember && !(await lockSession(s.session.id, unlock))) {
        mic?.getTracks().forEach((t) => t.stop());
        setError('This session is already open in another tab or window. Please continue there and close this one.');
        setPhase('error');
        return;
      }
      const cur = resuming.current?.res.session.id === s.session.id ? resuming.current : null;
      // Only a session that had begun is resumed; one that stopped before the intro simply starts.
      const resume: RunnerResume | null =
        cur && cur.res.startedAt != null
          ? {
              progress: cur.res.progress,
              stepIndex: Math.min(Math.max(cur.res.progress.stepIndex, cur.stored.stepIndex), s.steps.length),
              startedAt: cur.res.startedAt,
              elapsedMs: Math.max(0, cur.res.now - cur.res.startedAt),
              at: cur.at,
            }
          : null;
      const r = new SessionRunner({
        auth: { sessionId: s.session.id, secret: s.secret },
        start: s,
        consent: c,
        mic,
        audioEl: audioEl.current!,
        eye: eye.current,
        calibration: calibration.current,
        eyeDisabled: eyeDisabled.current,
        resume,
        onProgress: (stepIndex) => {
          if (remember) saveStoredSession(token, { sessionId: s.session.id, secret: s.secret, stepIndex });
        },
        onFinished: (url) => {
          clearStoredSession(token, s.session.id);
          unlock.current?.();
          setRedirectUrl(url);
          setPhase('done');
        },
      });
      (window as unknown as { __taRunner?: SessionRunner }).__taRunner = r;
      setRunner(r);
      setPhase('session');
      void r.start();
    },
    [token],
  );

  /** "Continue your session": this press is the user gesture the microphone and the audio output need. */
  const continueSession = async () => {
    if (!resuming.current || !start || !consent) return;
    setBusy(true);
    setResumeErr(null);
    audioContext();
    void audioEl.current?.play().catch(() => {});
    let mic: MediaStream | null = null;
    if (consent.audio && navigator.mediaDevices?.getUserMedia) {
      // Permission was given before the reload, so this normally does not prompt again.
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).catch(() => null);
    }
    setBusy(false);
    if (!mic && !start.moderated && !start.protocol.moderation.allowTextFallback) {
      setResumeErr('This study needs your microphone. Allow microphone access in your browser, then press Continue again.');
      return;
    }
    device.current = { mic };
    // (Eye tracking that was dropped before the reload — a poor calibration — stays off.)
    if (consent.eyeTracking && consent.eyeTrackingEffective !== false) setPhase('calibrate');
    else void launch(start, consent);
  };

  /** Someone else's session on a shared device: close it as abandoned and start from the beginning. */
  const startOver = () => {
    const cur = resuming.current;
    if (!cur) return;
    clearStoredSession(token, cur.stored.sessionId);
    clearStoredEvents(cur.stored.sessionId);
    void pApi.complete({ sessionId: cur.stored.sessionId, secret: cur.stored.secret }, 'abandoned').catch(() => {});
    resuming.current = null;
    setStart(null);
    setConsent(null);
    void load();
  };

  const afterDevice = (d: DeviceResult) => {
    device.current = d;
    audioContext();
    void audioEl.current?.play().catch(() => {});
    if (!start || !consent) return;
    if (!d.mic && !start.moderated && !start.protocol.moderation.allowTextFallback) {
      setError('This study needs a working microphone to talk with the moderator.');
      setPhase('error');
      return;
    }
    if (consent.eyeTracking) setPhase('calibrate');
    else void launch(start, consent);
  };

  const withdraw = async () => {
    if (!runner) return;
    if (start) clearStoredSession(token, start.session.id);
    unlock.current?.();
    try {
      await runner.withdraw();
      setDeleted(true);
    } catch {
      // Local capture has stopped regardless; the screen says that the deletion is still open.
      setDeleted(false);
    }
    setPhase('withdrawn');
  };

  const retryDeletion = async () => {
    try {
      await runner?.requestDeletion();
      setDeleted(true);
    } catch {
      /* still unreachable: the retry button stays */
    }
  };

  useEffect(
    () => () => {
      runner?.dispose();
      unlock.current?.();
    },
    [runner],
  );

  const body = (() => {
    switch (phase) {
      case 'loading':
        return <Loading />;
      case 'unavailable':
        return <Unavailable info={info} />;
      case 'landing':
        return (
          <>
            {desktopNote && <DesktopPreviewNote onDismiss={() => setDesktopNote(false)} />}
            <Landing info={info!} onStart={() => setPhase(info!.assignment ? 'rank' : 'consent')} />
          </>
        );
      case 'rank':
        return (
          <RankOptions
            prompt={info!.assignment!.prompt}
            options={info!.assignment!.options}
            onBack={() => setPhase('landing')}
            onDone={(r) => {
              ranking.current = r;
              setPhase('consent');
            }}
          />
        );
      case 'desktop':
        return <DesktopRequired info={info} />;
      case 'resume':
        return <Resume title={start?.protocol.title ?? ''} busy={busy} error={resumeErr} onContinue={() => void continueSession()} onStartOver={startOver} />;
      case 'consent':
        return info!.consentForm ? (
          <ConsentFormScreen
            info={info!}
            form={info!.consentForm}
            busy={busy}
            error={consentErr}
            serverErrors={fieldErrs}
            onAccept={(s) => void accept(s.choice, s)}
            onDecline={() => setPhase('declined')}
            onUnderAge={() => setPhase('underage')}
          />
        ) : (
          <Consent info={info!} onAccept={accept} busy={busy} error={consentErr} />
        );
      case 'declined':
        return <Declined />;
      case 'underage':
        return <UnderAge minAge={info?.consentForm?.minAge ?? 18} />;
      case 'device':
        return <DeviceCheck wantVoice={Boolean(consent?.audio)} allowTextFallback={Boolean(start?.moderated) || (start?.protocol.moderation.allowTextFallback ?? true)} moderated={Boolean(start?.moderated)} onDone={afterDevice} />;
      case 'calibrate':
        return (
          <Calibration
            onDone={(e, r) => {
              eye.current = e;
              calibration.current = r;
              eyeDisabled.current = null;
              e.positionPreview('hidden');
              e.stopMoveTraining();
              void launch(start!, consent!);
            }}
            onSkip={(why) => {
              eye.current = null;
              calibration.current = null;
              eyeDisabled.current = why;
              void launch(start!, { ...consent!, eyeTracking: false });
            }}
          />
        );
      case 'done':
        return <Done redirectUrl={redirectUrl} />;
      case 'withdrawn':
        return <Withdrawn onRetry={deleted ? undefined : retryDeletion} />;
      case 'error':
        return <ErrorScreen message={error ?? 'Unexpected error.'} onRetry={() => void load()} />;
      default:
        return null;
    }
  })();

  return (
    <>
      <audio ref={audioEl} autoPlay playsInline className="hidden" data-testid="moderator-audio" />
      {phase === 'session' && runner && start ? (
        <SessionView runner={runner} title={start.protocol.title || info?.title || ''} preview={preview || start.session.urlParams?.preview === '1'} onWithdraw={withdraw} />
      ) : (
        <Shell preview={preview} wide={phase === 'consent'}>
          {body}
        </Shell>
      )}
    </>
  );
}
