import { useEffect, useRef, useState } from 'react';
import type { AppTab } from '../types';

interface Props {
  tabs: AppTab[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** 右键标签时触发对应会话重新连接 */
  onReconnect: (sessionId: string) => void;
  onNew: () => void;
  /** 拖拽重排后回调新的标签顺序 */
  onReorder: (next: AppTab[]) => void;
  connStates: Record<string, boolean>;
}

/** 超过该像素才判定为拖动，避免手抖把单击选中误判为拖拽 */
const DRAG_THRESHOLD = 5;
/** 拖动到滚动区边缘多少像素内自动横向滚动 */
const EDGE_SCROLL_ZONE = 28;

interface PressState {
  id: string;
  startX: number;
  startY: number;
}

export function TabBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onReconnect,
  onNew,
  onReorder,
  connStates,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pressRef = useRef<PressState | null>(null);
  const draggingRef = useRef(false);
  const suppressClickRef = useRef(false);
  /** 记录松手前最后一次指针 X，供 finish 计算最终插入位置 */
  const lastClientXRef = useRef(0);
  /** 用 ref 保存最新 props，供全局 pointer 监听读取，避免反复解绑重绑 */
  const latestRef = useRef({ tabs, onSelect, onReorder });
  latestRef.current = { tabs, onSelect, onReorder };

  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [indicatorLeft, setIndicatorLeft] = useState<number>(0);

  // 鼠标滚轮（含触控板横向滑动）驱动标签区横向滚动；禁用默认行为避免带动外层
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (!delta) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0) return;
      const next = Math.min(max, Math.max(0, el.scrollLeft + delta));
      if (next !== el.scrollLeft) {
        e.preventDefault();
        el.scrollLeft = next;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // 激活标签或新增标签时，自动把当前标签滚入可见范围
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const active = el.querySelector('.tab.active') as HTMLElement | null;
    if (!active) return;
    const left = active.offsetLeft;
    const right = left + active.offsetWidth;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  }, [activeTabId, tabs.length]);

  /**
   * 根据指针位置计算插入下标（相对「移除被拖标签后」的数组）与指示线位置。
   * 用除被拖标签外的其余标签中心点做判定，指示线画在相邻标签的边缘间隙。
   */
  const calcDrop = (clientX: number, dragId: string) => {
    const el = scrollRef.current;
    if (!el) return null;
    const containerRect = el.getBoundingClientRect();
    const all = Array.from(el.querySelectorAll('.tab')) as HTMLElement[];
    const others = all.filter((node) => node.dataset.tabId !== dragId);

    let index = 0;
    for (const node of others) {
      const r = node.getBoundingClientRect();
      if (clientX > r.left + r.width / 2) index += 1;
      else break;
    }

    // 指示线落在第 index 个其余标签左缘，或末尾标签右缘；转换为滚动内容坐标
    let pointX: number;
    if (index < others.length) {
      pointX = others[index].getBoundingClientRect().left - 3;
    } else if (others.length > 0) {
      pointX = others[others.length - 1].getBoundingClientRect().right + 3;
    } else {
      pointX = containerRect.left + 6;
    }
    const indicatorLeft = pointX - containerRect.left + el.scrollLeft;
    return { index, indicatorLeft };
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const p = pressRef.current;
      if (!p) return;
      lastClientXRef.current = e.clientX;
      if (!draggingRef.current) {
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) <= DRAG_THRESHOLD) return;
        draggingRef.current = true;
        document.body.style.cursor = 'grabbing';
        setDraggingId(p.id);
      }
      e.preventDefault();
      const el = scrollRef.current;
      // 拖到滚动区边缘时自动横向滚动，方便拖动到视野外的标签位置
      if (el && el.scrollWidth > el.clientWidth) {
        const r = el.getBoundingClientRect();
        if (e.clientX < r.left + EDGE_SCROLL_ZONE) {
          el.scrollLeft = Math.max(0, el.scrollLeft - 10);
        } else if (e.clientX > r.right - EDGE_SCROLL_ZONE) {
          el.scrollLeft = Math.min(el.scrollWidth - el.clientWidth, el.scrollLeft + 10);
        }
      }
      const drop = calcDrop(e.clientX, p.id);
      if (drop) {
        setDropIndex(drop.index);
        setIndicatorLeft(drop.indicatorLeft);
      }
    };
    const finish = () => {
      const p = pressRef.current;
      const wasDragging = draggingRef.current;
      document.body.style.cursor = '';
      pressRef.current = null;
      draggingRef.current = false;
      setDraggingId(null);
      setDropIndex(null);
      if (wasDragging && p) {
        // 抑制拖拽结束后的 click，避免误选中/误触发
        suppressClickRef.current = true;
        setTimeout(() => { suppressClickRef.current = false; }, 0);
        const { tabs: cur, onReorder } = latestRef.current;
        const from = cur.findIndex((t) => t.id === p.id);
        const drop = calcDrop(lastClientXRef.current, p.id);
        if (from >= 0 && drop) {
          const rest = cur.filter((t) => t.id !== p.id);
          const to = Math.min(drop.index, rest.length);
          if (to !== from) {
            const moved = [...rest];
            moved.splice(to, 0, cur[from]);
            onReorder(moved);
          }
        }
      }
    };
    const onCancel = () => {
      document.body.style.cursor = '';
      pressRef.current = null;
      draggingRef.current = false;
      setDraggingId(null);
      setDropIndex(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, []);

  const beginPress = (e: React.PointerEvent, t: AppTab) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.tab-close')) return;
    lastClientXRef.current = e.clientX;
    pressRef.current = { id: t.id, startX: e.clientX, startY: e.clientY };
  };

  return (
    <div className="tabbar">
      <div className="tabbar-scroll" ref={scrollRef}>
        {tabs.map((t) => (
          <div
            key={t.id}
            data-tab-id={t.id}
            className={`tab ${t.id === activeTabId ? 'active' : ''} ${t.id === draggingId ? 'dragging' : ''}`}
            title={`${t.title}（单击选中，拖动重排，右键重新连接，Ctrl+Shift+W 关闭）`}
            onPointerDown={(e) => beginPress(e, t)}
            onClick={() => {
              if (suppressClickRef.current) return;
              onSelect(t.id);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onSelect(t.id);
              onReconnect(t.sessionId);
            }}
          >
            <span
              className={`conn-dot ${connStates[t.sessionId] ? 'online' : 'offline'}`}
              title={connStates[t.sessionId] ? '已连接' : '未连接 / 已断开'}
            />
            <span className="tab-title">{t.title}</span>
            <button
              className="tab-close"
              title="关闭标签"
              onClick={(e) => {
                e.stopPropagation();
                onClose(t.id);
              }}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        ))}
        {draggingId && dropIndex !== null && (
          <div className="tab-drag-indicator" style={{ left: indicatorLeft }} />
        )}
      </div>
      <button className="tab-add" title="选择已有终端 / 新建终端 (Ctrl+Shift+T)" onClick={onNew}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 3.2v9.6M3.2 8h9.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
