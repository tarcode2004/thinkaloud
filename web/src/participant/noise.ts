// What a speech recogniser writes when nobody (or nobody meant) spoke: one classifier for every
// participant transcript, on top of the shared short-fragment heuristics (isLikelyNoise). Used by the
// runner so that noise is never an answer, never a turn, never resets the "participant has finished"
// timers and never keeps the moderator from finishing a sentence it was cut off in.
import { isLikelyNoise, type NoiseCheck } from '@thinkaloud/shared';

const norm = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Whole transcripts that speech-to-text models invent from silence, breathing, keyboard clicks or a
 * distant voice (Whisper's well-known "thank you" family and subtitle credits). Only an utterance
 * that is nothing but one of these is noise: "Thank you, that was easy." is a real answer.
 */
const HALLUCINATIONS = new Set(
  [
    'thank you',
    'thank you very much',
    'thank you so much',
    'thank you for watching',
    'thank you for listening',
    'thank you for your attention',
    'thanks',
    'thanks for watching',
    'thanks for listening',
    'thank you bye',
    'thank you bye bye',
    'you',
    'bye',
    'bye bye',
    'goodbye',
    'see you next time',
    'see you in the next video',
    'please subscribe',
    'subscribe',
    'like and subscribe',
    "don't forget to subscribe",
    'music',
    'applause',
    'laughter',
    'silence',
    'blank audio',
    'no audio',
    'inaudible',
    'vielen dank',
    'danke',
    'danke schön',
    'tschüss',
    'merci',
    "merci d'avoir regardé",
    'gracias',
    'gracias por ver el video',
    'grazie',
    'obrigado',
    'teşekkürler',
    'izlediğiniz için teşekkürler',
  ].map(norm),
);

/** Subtitle credits and channel sign-offs, wherever they appear in a short transcript. */
const CREDITS =
  /\b(subtitles?|captions?|transcri(bed|ption)|translat(ed|ion)|untertitel|sous[- ]titres?|subt[ií]tulos?|sottotitoli|altyaz[ıi])\b.{0,40}\b(by|von|par|por|di|der|amara|community|zdf|funk)\b|amara\.org|\bwww\.[a-z0-9-]+\.[a-z]{2,}|^\W*[♪♫]/i;

/** The instruction we give the recogniser, echoed back as if it had been said. */
const PROMPT_ECHO = /^(please )?transcribe (only|clearly|the|this|in)\b|\b(leave|left) background noise untranscribed\b|\bclearly spoken \p{L}+ words\b|\ba usability[- ]test participant thinking aloud\b/iu;

/**
 * Is `text` an echo of the transcription prompt the server sent with the session (see
 * `transcriptionConfig` in the participant routes)? True when every word of a short transcript comes
 * from the prompt and it either repeats a stretch of it word for word or contains one of its rare
 * long words ("transcribe", "untranscribed", "usability", "participant").
 */
export function isPromptEcho(text: string, prompt?: string | null): boolean {
  const t = norm(text);
  if (!t) return false;
  if (PROMPT_ECHO.test(t)) return true;
  const p = prompt ? norm(prompt) : '';
  if (!p) return false;
  const words = t.split(' ');
  if (words.length < 2 || words.length > 30) return false;
  if (words.length >= 3 && p.includes(t)) return true;
  const vocab = new Set(p.split(' '));
  if (!words.every((w) => vocab.has(w))) return false;
  return words.some((w) => w.length >= 9);
}

/** A transcript that is entirely a known recogniser artefact (hallucination, credit line, prompt echo). */
export function isSttArtifact(text: string, prompt?: string | null): boolean {
  const t = norm(text);
  if (!t) return true;
  if (HALLUCINATIONS.has(t)) return true;
  if (t.split(' ').length <= 14 && CREDITS.test(text)) return true;
  return isPromptEcho(text, prompt);
}

/** The one question the runner asks about a participant transcript: is this not the participant talking to us? */
export function isNoiseTranscript(check: NoiseCheck & { prompt?: string | null }): boolean {
  return isSttArtifact(check.text, check.prompt) || isLikelyNoise(check);
}

/** Number of real words in `text` (for "is this a substantive answer?"). */
export function wordCount(text: string): number {
  const t = norm(text);
  return t ? t.split(' ').length : 0;
}
