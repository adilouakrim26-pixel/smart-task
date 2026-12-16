import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';

interface PullToRefreshProps {
  onRefresh: () => void | Promise<void>;
  refreshing?: boolean;
}

const TRIGGER_THRESHOLD = 68;
const MAX_PULL = 96;

function hasScrolledAncestor(target: EventTarget | null): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== document.documentElement && node !== document.body) {
    if (node instanceof HTMLElement) {
      if (node.scrollTop > 1) {
        return true;
      }
      const style = window.getComputedStyle(node);
      const overflowY = style.overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        node.scrollHeight > node.clientHeight + 2 &&
        node.scrollTop > 0
      ) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function isInteractiveOrBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [data-no-pull-refresh="true"], .fixed.inset-0'
    )
  );
}

export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  onRefresh,
  refreshing = false,
}) => {
  const [pullDistance, setPullDistance] = useState(0);
  const [isTriggering, setIsTriggering] = useState(false);

  const trackingRef = useRef(false);
  const startYRef = useRef(0);
  const startXRef = useRef(0);
  const pullRef = useRef(0);
  const triggeringRef = useRef(false);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    triggeringRef.current = refreshing || isTriggering;
  }, [refreshing, isTriggering]);

  useEffect(() => {
    const handleTouchStart = (e: TouchEvent) => {
      if (triggeringRef.current || e.touches.length !== 1) {
        trackingRef.current = false;
        return;
      }
      if ((window.scrollY || document.documentElement.scrollTop || 0) > 2) {
        trackingRef.current = false;
        return;
      }
      if (isInteractiveOrBlockedTarget(e.target) || hasScrolledAncestor(e.target)) {
        trackingRef.current = false;
        return;
      }
      trackingRef.current = true;
      startYRef.current = e.touches[0].clientY;
      startXRef.current = e.touches[0].clientX;
      pullRef.current = 0;
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        trackingRef.current = false;
        if (pullRef.current !== 0) {
          pullRef.current = 0;
          setPullDistance(0);
        }
        return;
      }
      if (!trackingRef.current || triggeringRef.current || e.touches.length !== 1) {
        return;
      }
      if ((window.scrollY || document.documentElement.scrollTop || 0) > 2) {
        trackingRef.current = false;
        pullRef.current = 0;
        setPullDistance(0);
        return;
      }

      const dy = e.touches[0].clientY - startYRef.current;
      const dx = Math.abs(e.touches[0].clientX - startXRef.current);

      if (dy <= 0 || (pullRef.current === 0 && dx > dy)) {
        trackingRef.current = false;
        if (pullRef.current !== 0) {
          pullRef.current = 0;
          setPullDistance(0);
        }
        return;
      }

      if (dy > 10) {
        const damped = Math.min(MAX_PULL, (dy - 10) * 0.48);
        pullRef.current = damped;
        setPullDistance(damped);
      }
    };

    const handleTouchEnd = () => {
      if (!trackingRef.current) return;
      trackingRef.current = false;

      if (pullRef.current >= TRIGGER_THRESHOLD && !triggeringRef.current) {
        triggeringRef.current = true;
        setIsTriggering(true);
        setPullDistance(58);
        pullRef.current = 0;
        void Promise.resolve(onRefreshRef.current()).catch(() => {
          triggeringRef.current = false;
          setIsTriggering(false);
          setPullDistance(0);
        });
      } else {
        pullRef.current = 0;
        setPullDistance(0);
      }
    };

    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: true });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    window.addEventListener('touchcancel', handleTouchEnd, { passive: true });

    return () => {
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchEnd);
    };
  }, []);

  const active = refreshing || isTriggering;
  const visible = active || pullDistance > 6;
  if (!visible) return null;

  const progress = Math.min(1, pullDistance / TRIGGER_THRESHOLD);
  const ready = active || pullDistance >= TRIGGER_THRESHOLD;
  const translateY = active ? 16 : Math.max(-44, pullDistance - 42);

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center"
      style={{
        transform: `translate3d(0, ${translateY}px, 0)`,
        opacity: active ? 1 : Math.min(1, progress * 1.15),
        transition: trackingRef.current ? 'none' : 'transform 200ms ease-out, opacity 200ms ease-out',
      }}
    >
      <div
        className={`inline-flex items-center gap-2 rounded-full px-3.5 py-2 shadow-lg border backdrop-blur-md text-xs font-semibold transition-colors ${
          ready
            ? 'bg-rose-700 text-white border-rose-600'
            : 'bg-white/95 dark:bg-[#141a26]/95 text-slate-700 dark:text-slate-200 border-stone-200/90 dark:border-white/[0.12]'
        }`}
      >
        <RefreshCw
          className={`w-4 h-4 ${active ? 'animate-spin' : ''}`}
          style={
            active
              ? undefined
              : {
                  transform: `rotate(${Math.round(progress * 270)}deg)`,
                }
          }
          strokeWidth={2.1}
        />
        <span>
          {active
            ? 'Actualisation…'
            : ready
              ? 'Relâcher pour mettre à jour'
              : 'Tirer pour actualiser'}
        </span>
      </div>
    </div>
  );
};
