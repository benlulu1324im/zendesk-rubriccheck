import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RubricRecord } from '@rubriccheck/shared';
import { CheckIcon, ChevronIcon, CloseIcon, PlusIcon, SearchIcon } from './Icons';

interface RubricSelectProps {
  rubrics: RubricRecord[];
  selectedId: string | null;
  draftName: string;
  draftCriteriaCount: number;
  isAdmin: boolean;
  onSelect: (rubric: RubricRecord) => void;
  onCreateNew: () => void;
}

export function RubricSelect({
  rubrics,
  selectedId,
  draftName,
  draftCriteriaCount,
  isAdmin,
  onSelect,
  onCreateNew,
}: RubricSelectProps) {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [coords, setCoords] = useState<{ top: number; left: number; width: number }>({
    top: 0,
    left: 0,
    width: 320,
  });

  const selectedRubric = useMemo(
    () => (selectedId ? rubrics.find((r) => r.id === selectedId) ?? null : null),
    [rubrics, selectedId],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rubrics;
    return rubrics.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        (r.description && r.description.toLowerCase().includes(q)),
    );
  }, [rubrics, query]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 10;
    const width = Math.min(Math.max(rect.width, 300), window.innerWidth - margin * 2);
    const maxPopHeight = 360;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
    const popHeight = popoverRef.current?.offsetHeight || Math.min(maxPopHeight, 260);
    const left = Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left));
    const top = openAbove
      ? Math.max(margin, rect.top - popHeight - 6)
      : Math.min(window.innerHeight - margin - 120, rect.bottom + 6);
    setCoords({ top, left, width });
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const currentIdx = selectedId ? rubrics.findIndex((r) => r.id === selectedId) : 0;
    setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
    updatePosition();
    const rafId = requestAnimationFrame(() => {
      updatePosition();
      searchRef.current?.focus();
    });

    const onScrollOrResize = () => updatePosition();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current &&
        !triggerRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, rubrics, selectedId, updatePosition]);

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(Math.max(0, filtered.length - 1));
    }
  }, [filtered.length, activeIndex]);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
      );
    } else if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault();
      onSelect(filtered[activeIndex]);
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const displayName = selectedRubric
    ? selectedRubric.name
    : draftName.trim() || 'Untitled rubric';
  const displayCriteriaCount = selectedRubric
    ? selectedRubric.criteria.length
    : draftCriteriaCount;

  return (
    <div className="rubric-select-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`rubric-select-trigger ${open ? 'open' : ''} ${!selectedId ? 'is-draft' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label="Select rubric"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="rubric-select-trigger-left">
          <span className="rubric-select-trigger-name" title={displayName}>
            {displayName}
          </span>
          {selectedRubric?.isDefault && <span className="badge badge-pass rubric-select-badge">Default</span>}
          {!selectedId && <span className="badge badge-warn rubric-select-badge">Unsaved</span>}
        </span>
        <span className="rubric-select-trigger-right">
          <span className="rubric-select-count num">{displayCriteriaCount} crit</span>
          <ChevronIcon size={14} rotated={open} />
        </span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            className="rubric-select-popover"
            style={{ top: coords.top, left: coords.left, width: coords.width }}
          >
            <div className="rubric-select-search-wrap">
              <span className="rubric-select-search-icon">
                <SearchIcon size={14} />
              </span>
              <input
                ref={searchRef}
                type="text"
                className="rubric-select-search-input"
                placeholder="Search rubrics…"
                aria-label="Search rubrics"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
              />
              {query && (
                <button
                  type="button"
                  className="rubric-select-search-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery('');
                    searchRef.current?.focus();
                  }}
                >
                  <CloseIcon size={12} />
                </button>
              )}
            </div>

            <div
              id={listboxId}
              role="listbox"
              aria-label="Workspace rubrics"
              className="rubric-select-list"
            >
              {!selectedId && !query.trim() && (
                <div className="rubric-select-option selected draft" role="option" aria-selected="true">
                  <div className="rubric-select-opt-main">
                    <span className="rubric-select-opt-name">
                      {draftName.trim() || 'Untitled rubric'}
                    </span>
                    <span className="badge badge-warn rubric-select-badge">Unsaved</span>
                  </div>
                  <span className="rubric-select-opt-meta num">
                    {draftCriteriaCount} crit
                    <CheckIcon size={13} />
                  </span>
                </div>
              )}

              {filtered.length === 0 ? (
                <div className="rubric-select-empty">
                  No rubrics match &ldquo;{query.trim()}&rdquo;
                </div>
              ) : (
                filtered.map((r, idx) => {
                  const isSelected = selectedId === r.id;
                  const isHighlighted = idx === activeIndex;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`rubric-select-option ${isSelected ? 'selected' : ''} ${
                        isHighlighted ? 'highlighted' : ''
                      }`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        onSelect(r);
                        setOpen(false);
                        triggerRef.current?.focus();
                      }}
                    >
                      <span className="rubric-select-opt-main">
                        <span className="rubric-select-opt-name" title={r.name}>
                          {r.name}
                        </span>
                        {r.isDefault && (
                          <span className="badge badge-pass rubric-select-badge">Default</span>
                        )}
                      </span>
                      <span className="rubric-select-opt-meta num">
                        <span>{r.criteria.length} crit</span>
                        {isSelected && (
                          <span className="rubric-select-check">
                            <CheckIcon size={13} />
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {isAdmin && (
              <div className="rubric-select-footer">
                <button
                  type="button"
                  className="rubric-select-new-btn"
                  onClick={() => {
                    setOpen(false);
                    onCreateNew();
                  }}
                >
                  <PlusIcon size={13} />
                  <span>Create new rubric</span>
                </button>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
