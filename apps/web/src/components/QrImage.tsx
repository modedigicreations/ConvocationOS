'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/**
 * Renders any string as a scannable QR code (PNG data URL) entirely in the
 * browser. Used for offline-verifiable delegate badge tokens and for the
 * shareable public-registration link. CSP allows `img-src data:`.
 */
export function QrImage({
  value,
  size = 160,
  alt
}: {
  value: string;
  size?: number;
  alt: string;
}): React.JSX.Element | null {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(value, { margin: 1, width: size, errorCorrectionLevel: 'M' })
      .then((url) => {
        if (active) setSrc(url);
      })
      .catch(() => {
        if (active) setSrc(null);
      });
    return () => {
      active = false;
    };
  }, [value, size]);

  if (!src) return null;

  return (
    <img
      src={src}
      width={size}
      height={size}
      alt={alt}
      style={{ background: '#ffffff', padding: '0.5rem', borderRadius: '0.5rem' }}
    />
  );
}
