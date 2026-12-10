// Participant-facing protocol text (task instructions, question prompts, scripts) with the little
// structure researchers may give it: blank-line paragraphs and "1. " / "- " lists (parseTextBlocks in
// shared/moderator.ts). Everything is rendered as React text nodes — no HTML, no Markdown, nothing
// from the protocol is ever interpreted as markup.
import { Fragment } from 'react';
import { parseTextBlocks } from '@thinkaloud/shared';
import { cn } from '../ui/index.tsx';

export function RichText({ text, className, ...rest }: { text: string; className?: string } & Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>) {
  const blocks = parseTextBlocks(text);
  return (
    <div className={cn('space-y-[0.6em] [overflow-wrap:anywhere]', className)} {...rest}>
      {blocks.map((b, i) =>
        b.type === 'p' ? (
          <p key={i}>
            {b.lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {l}
              </Fragment>
            ))}
          </p>
        ) : b.type === 'ol' ? (
          <ol key={i} className="list-decimal space-y-[0.3em] pl-[1.4em] marker:font-medium marker:tabular-nums marker:text-secondary">
            {b.items.map((it, j) => (
              <li key={j} className="pl-[0.2em]">
                {it}
              </li>
            ))}
          </ol>
        ) : (
          <ul key={i} className="list-disc space-y-[0.3em] pl-[1.4em] marker:text-tertiary">
            {b.items.map((it, j) => (
              <li key={j} className="pl-[0.2em]">
                {it}
              </li>
            ))}
          </ul>
        ),
      )}
    </div>
  );
}
