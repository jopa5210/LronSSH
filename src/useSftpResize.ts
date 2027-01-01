/** SFTP 文件列表列宽与目录树宽度的指针拖动、约束及本地缓存 */

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  BOUNDARY_PAIRS,
  COL_WIDTHS_KEY,
  MAX_COL_WIDTHS,
  MIN_COL_WIDTHS,
  NAME_COL_MAX,
  NAME_COL_MIN,
  NAME_WIDTH_KEY,
  TREE_MAX_WIDTH,
  TREE_MIN_WIDTH,
  TREE_WIDTH_KEY,
  loadColWidths,
  loadNameWidth,
  loadTreeWidth,
  type Boundary,
  type ColKey,
} from './sftpColumns';

export function useSftpResize() {
  const [colWidths, setColWidths] = useState<Record<ColKey, number>>(loadColWidths);
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const [nameWidth, setNameWidth] = useState<number>(loadNameWidth);
  const nameWidthRef = useRef(nameWidth);
  nameWidthRef.current = nameWidth;
  const [resizingBoundary, setResizingBoundary] = useState<Boundary | null>(null);
  const [treeWidth, setTreeWidth] = useState<number>(loadTreeWidth);
  const treeWidthRef = useRef(treeWidth);
  treeWidthRef.current = treeWidth;
  const suppressSortUntilRef = useRef(0);
  const treeResizeRef = useRef<{ startX: number; startWidth: number; moved: boolean } | null>(null);
  const resizeRef = useRef<{
    boundary: Boundary;
    startX: number;
    startWidths: Record<ColKey, number>;
    startNameWidth: number;
    moved: boolean;
  } | null>(null);

  // 把最新处理函数放进 ref，由 useEffect([]) 里的稳定监听器转发调用。
  // 这样 React Fast Refresh 热更新时即使不重跑 effect，也能执行到最新公式，
  // 避免窗口上残留旧版 onMove 闭包导致列宽约束失效。
  const onColMove = (e: PointerEvent) => {
    const r = resizeRef.current;
    if (!r) return;
    const dx = e.clientX - r.startX;
    if (Math.abs(dx) > 2) r.moved = true;
    const { left, right } = BOUNDARY_PAIRS[r.boundary];
    const start = r.startWidths;
    if (!left) {
      // 边界 0：文件名列独立宽度，向右拖 dx>0 → 文件名列变宽，size 列不变
      const next = Math.min(NAME_COL_MAX, Math.max(NAME_COL_MIN, r.startNameWidth + dx));
      setNameWidth((prev) => (prev === next ? prev : next));
      return;
    }
    // 向右拖 dx>0 → 右列变窄、左列等量变宽，即 newRight = start[right] - dx。
    // 约束右列宽度的上下限，确保参与拖动的两列都留在 [MIN, MAX] 内、不会塌陷重叠。
    let rightMin = MIN_COL_WIDTHS[right];
    let rightMax = MAX_COL_WIDTHS[right];
    // 左列 + 右列之和守恒：左列 = start[left] + start[right] - newRight
    // 要求 MIN[left] <= 左列 <= MAX[left] → 反推 right 的上下限
    const pairSum = start[left] + start[right];
    rightMax = Math.min(rightMax, pairSum - MIN_COL_WIDTHS[left]);
    rightMin = Math.max(rightMin, pairSum - MAX_COL_WIDTHS[left]);
    rightMin = Math.min(rightMin, rightMax);
    const newRight = Math.min(rightMax, Math.max(rightMin, start[right] - dx));
    const next: Record<ColKey, number> = { ...start, [right]: newRight };
    next[left] = start[left] + start[right] - newRight;
    setColWidths((prev) =>
      (Object.keys(next) as ColKey[]).every((k) => prev[k] === next[k]) ? prev : next,
    );
  };
  const onColUp = () => {
    const r = resizeRef.current;
    if (!r) return;
    resizeRef.current = null;
    setResizingBoundary(null);
    document.documentElement.classList.remove('col-resizing');
    if (r.moved) {
      suppressSortUntilRef.current = Date.now() + 300;
      try {
        localStorage.setItem(COL_WIDTHS_KEY, JSON.stringify(colWidthsRef.current));
        localStorage.setItem(NAME_WIDTH_KEY, String(nameWidthRef.current));
      } catch { /* ignore */ }
    }
  };
  // 目录树宽度拖拽：同样走 ref 转发，避免 HMR 旧闭包
  const onTreeMove = (e: PointerEvent) => {
    const r = treeResizeRef.current;
    if (!r) return;
    const dx = e.clientX - r.startX;
    if (Math.abs(dx) > 2) r.moved = true;
    const next = Math.min(TREE_MAX_WIDTH, Math.max(TREE_MIN_WIDTH, r.startWidth + dx));
    setTreeWidth((prev) => (prev === next ? prev : next));
  };
  const onTreeUp = () => {
    const r = treeResizeRef.current;
    if (!r) return;
    treeResizeRef.current = null;
    document.documentElement.classList.remove('tree-resizing');
    if (r.moved) {
      try { localStorage.setItem(TREE_WIDTH_KEY, String(treeWidthRef.current)); } catch { /* ignore */ }
    }
  };
  const handlersRef = useRef({ onColMove, onColUp, onTreeMove, onTreeUp });
  handlersRef.current = { onColMove, onColUp, onTreeMove, onTreeUp };

  useEffect(() => {
    const move = (e: PointerEvent) => {
      handlersRef.current.onColMove(e);
      handlersRef.current.onTreeMove(e);
    };
    const up = () => {
      handlersRef.current.onColUp();
      handlersRef.current.onTreeUp();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  const startTreeResize = (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    treeResizeRef.current = {
      startX: e.clientX,
      startWidth: treeWidthRef.current,
      moved: false,
    };
    document.documentElement.classList.add('tree-resizing');
  };

  const startColResize = (boundary: Boundary) => (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // 起点先归位到合法区间，自愈此前可能拖出的异常列宽
    const cur = colWidthsRef.current;
    const startWidths = Object.fromEntries(
      (Object.keys(cur) as ColKey[]).map((k) => [
        k,
        Math.min(MAX_COL_WIDTHS[k], Math.max(MIN_COL_WIDTHS[k], cur[k])),
      ]),
    ) as Record<ColKey, number>;
    resizeRef.current = {
      boundary,
      startX: e.clientX,
      startWidths,
      startNameWidth: Math.min(NAME_COL_MAX, Math.max(NAME_COL_MIN, nameWidthRef.current)),
      moved: false,
    };
    setResizingBoundary(boundary);
    document.documentElement.classList.add('col-resizing');
  };

  return {
    colWidths,
    nameWidth,
    treeWidth,
    resizingBoundary,
    suppressSortUntilRef,
    startTreeResize,
    startColResize,
  };
}
