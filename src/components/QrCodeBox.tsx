import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

interface QrCodeBoxProps {
  value: string;
  size?: number;
  label?: string;
}

export function QrCodeBox({ value, size = 184, label }: QrCodeBoxProps) {
  const [dataUrl, setDataUrl] = useState<string>('');
  const [error, setError] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    if (!value) {
      setDataUrl('');
      return;
    }

    QRCode.toDataURL(value, {
      width: size,
      margin: 2,
      color: {
        dark: '#09090B',
        light: '#FFFFFF',
      },
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (!cancelled) {
          setDataUrl(url);
          setError('');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError('Payload too large for QR; use Copy Token instead.');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [value, size]);

  if (error) {
    return (
      <div className="flex items-center justify-center border-2 border-[#3F3F46] bg-[#18181B] p-4 text-center text-xs text-[#A1A1AA]">
        {error}
      </div>
    );
  }

  if (!dataUrl) {
    return (
      <div
        style={{ width: size, height: size }}
        className="animate-pulse border-2 border-[#3F3F46] bg-[#18181B]"
      />
    );
  }

  return (
    <div className="inline-flex flex-col items-center gap-2.5">
      <div className="border-2 border-[#F4F4F5] bg-white p-2 shadow-[4px_4px_0_0_#FACC15]">
        <img
          src={dataUrl}
          alt={label || 'Pairing QR Code'}
          width={size}
          height={size}
          className="block"
        />
      </div>
      {label ? (
        <span className="text-xs text-[#A1A1AA] font-mono tabular-nums">{label}</span>
      ) : null}
    </div>
  );
}
