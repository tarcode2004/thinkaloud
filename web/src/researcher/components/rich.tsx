// Building blocks with heavy libraries (marked, qrcode). Kept out of ./index.tsx so the landing page,
// sign-in and the app shell don't download them.
import { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { cn } from '../../ui/index.tsx';
import { safeMarkdown } from '../../lib/markdown.ts';

export function Markdown({ text, className }: { text: string; className?: string }) {
  // Sanitised: raw HTML is shown as text and links are limited to http(s)/mailto/tel.
  const html = useMemo(() => safeMarkdown(text), [text]);
  return <div className={cn('prose-ta text-[14px] text-label', className)} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function QR({ value, size = 180, className }: { value: string; size?: number; className?: string }) {
  const [src, setSrc] = useState<string>('');
  useEffect(() => {
    QRCode.toDataURL(value, { width: size * 2, margin: 1, color: { dark: '#1d1d1f', light: '#ffffff' } }).then(setSrc, () => setSrc(''));
  }, [value, size]);
  return src ? <img src={src} width={size} height={size} alt="QR code" className={className} /> : <div style={{ width: size, height: size }} className="animate-pulse rounded bg-fill" />;
}

