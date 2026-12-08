import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface InfoTooltipProps {
  text: string;
  label?: string;
}

export function InfoTooltip({ text, label = 'More information' }: InfoTooltipProps) {
  const tooltipId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number; placement: 'top' | 'bottom' }>({
    top: 0,
    left: 0,
    placement: 'top',
  });

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popWidth = Math.min(248, Math.max(180, window.innerWidth - 24));
    const popHeight = popoverRef.current?.offsetHeight || 72;
    const margin = 10;
    const gap = 7;

    let left = rect.left + rect.width / 2 - popWidth / 2;
    left = Math.max(margin, Math.min(window.innerWidth - popWidth - margin, left));

    const fitsAbove = rect.top - popHeight - gap >= margin;
    const placement: 'top' | 'bottom' = fitsAbove ? 'top' : 'bottom';
    const top = fitsAbove ? rect.top - popHeight - gap : rect.bottom + gap;

    setCoords({ top, left, placement });
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const rafId = requestAnimationFrame(updatePosition);

    const onScrollOrResize = () => updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false);
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current &&
        !triggerRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setPinned(false);
        setOpen(false);
      }
    };

    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    return () => cancelPendingClose();
  }, [cancelPendingClose]);

  const scheduleHoverClose = () => {
    if (pinned) return;
    cancelPendingClose();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, 110);
  };

  return (
    <span className="info-tip-anchor">
      <button
        ref={triggerRef}
        type="button"
        className={`info-tip-btn ${open ? 'active' : ''}`}
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onMouseEnter={() => {
          cancelPendingClose();
          setOpen(true);
        }}
        onMouseLeave={scheduleHoverClose}
        onFocus={() => {
          cancelPendingClose();
          setOpen(true);
        }}
        onBlur={() => {
          if (!pinned) {
            setOpen(false);
          }
        }}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          cancelPendingClose();
          setPinned((prev) => {
            const next = !prev;
            setOpen(next);
            return next;
          });
        }}
      >
        <span aria-hidden="true">?</span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={tooltipId}
            role="tooltip"
            className={`info-tip-popover info-tip-${coords.placement}`}
            style={{ top: coords.top, left: coords.left }}
            onMouseEnter={cancelPendingClose}
            onMouseLeave={scheduleHoverClose}
          >
            {text}
          </div>,
          document.body,
        )}
    </span>
  );
}
