import React, { useState } from 'react';
import type { ModuleCoverSpec } from '../constants/moduleCovers';

interface ModuleCoverBackdropProps {
  cover: ModuleCoverSpec;
  alt: string;
  interactive?: boolean;
  compact?: boolean;
  scrim?: boolean;
}

export const ModuleCoverBackdrop: React.FC<ModuleCoverBackdropProps> = ({
  cover,
  alt,
  interactive = false,
  compact = false,
  scrim = true,
}) => {
  const [failedUrl, setFailedUrl] = useState<string>('');
  const showImage = Boolean(cover.imageUrl && failedUrl !== cover.imageUrl);

  return (
    <>
      {/* Seamless dark studio base gradient (also serves as graceful offline/error fallback) */}
      <div aria-hidden="true" className={`absolute inset-0 ${cover.gradient}`} />
      {!showImage && cover.glowClass && (
        <div aria-hidden="true" className={`absolute inset-0 ${cover.glowClass}`} />
      )}

      {showImage && cover.imageUrl && (
        <img
          src={cover.imageUrl}
          alt={alt}
          loading={compact ? 'eager' : 'lazy'}
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(cover.imageUrl || '')}
          className={`absolute inset-0 w-full h-full object-cover ${
            cover.objectPositionClass || 'object-right'
          } ${
            interactive
              ? 'transition-transform duration-500 ease-out will-change-transform group-hover:scale-[1.06]'
              : ''
          }`}
        />
      )}

      {/* Feather-light directional scrim keeping right-side sculptures vivid & left/bottom text legible */}
      {scrim && (
        <>
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-r from-black/68 via-black/26 to-transparent"
          />
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-t from-black/72 via-black/10 to-transparent"
          />
        </>
      )}
    </>
  );
};
