import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface HintTipProps {
  /** 完整的说明文案，悬停图标时展示 */
  text: string;
  size?: number;
}

const GAP = 7;
const EDGE = 8;

/** 圆形线性提示图标 + 悬停浮层；浮层挂载到 body，避免被弹窗的 overflow 裁切 */
export function HintTip({ text, size = 14 }: HintTipProps) {
  const iconRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setOpen(false), 120);
  }, [cancelClose]);

  const updatePos = useCallback(() => {
    const icon = iconRef.current;
    const tip = tipRef.current;
    if (!icon || !tip) return;
    const r = icon.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    // 优先放在图标上方，上方空间不足则放到下方
    const above = r.top - h - GAP >= EDGE;
    const rawTop = above ? r.top - h - GAP : r.bottom + GAP;
    const top = Math.max(EDGE, Math.min(rawTop, window.innerHeight - h - EDGE));
    const rawLeft = r.left + r.width / 2 - w / 2;
    const left = Math.max(EDGE, Math.min(rawLeft, window.innerWidth - w - EDGE));
    setPos({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    window.addEventListener('resize', updatePos);
    window.addEventListener('scroll', updatePos, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [open, updatePos]);

  useLayoutEffect(() => () => cancelClose(), [cancelClose]);

  return (
    <>
      <button
        ref={iconRef}
        type="button"
        className="hint-tip-icon"
        aria-label="查看功能说明"
        onMouseEnter={() => { cancelClose(); setOpen(true); }}
        onMouseLeave={scheduleClose}
        onFocus={() => { cancelClose(); setOpen(true); }}
        onBlur={scheduleClose}
        onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((v) => !v); }}
      >
        <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <circle cx="8" cy="4.9" r="0.85" fill="currentColor" />
          <path d="M8 7.4v4.1" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
        </svg>
      </button>
      {open && createPortal(
        <div
          ref={tipRef}
          className="hint-tip-pop"
          style={{
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            visibility: pos ? 'visible' : 'hidden',
          }}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          {text}
        </div>,
        document.body,
      )}
    </>
  );
}
