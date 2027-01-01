/**
 * 自绘细滚动条：macOS WKWebView 在「始终显示滚动条」下使用系统 NSScroller，
 * 会忽略 ::-webkit-scrollbar 与 scrollbar-color，且滑块偏宽、颜色不受主题控制。
 * 这里统一隐藏原生滚动条，为所有可滚动容器挂一条贴边的自绘滑块。
 */

const BAR_WIDTH = 6;
const BAR_INSET = 4;
const MIN_THUMB = 24;

/** 需要自绘滚动条的容器；新挂载的弹窗/面板由全局 MutationObserver 自动补挂 */
const SCROLL_SELECTOR = [
  '.xterm-viewport',
  '.sidebar',
  '.sftp-tree',
  '.sftp-files',
  '.sysinfo',
  '.transfer-list',
  '.modal-body',
  '.picker-body',
  '.settings-content',
  '.fe-code-scroll',
  '.pn-table-wrap',
  '.pn-detail-scroll',
  '.sync-conflict-list',
].join(',');

interface Attached {
  el: HTMLElement;
  host: HTMLElement;
  bar: HTMLDivElement;
  thumb: HTMLDivElement;
  /** 终端滚动条贴 pane 右边缘；其余容器贴自身右边缘 */
  anchorPane: boolean;
  resizeObs: ResizeObserver;
  mutationObs: MutationObserver;
}

/** 特殊容器（如 xterm 6 虚拟滚动）的真实滚动度量；由宿主组件注册 */
export interface ScrollMetrics {
  scrollTop: number;
  maxScroll: number;
  scrollHeight: number;
  clientHeight: number;
  setScrollTop?: (value: number) => void;
}

const attached = new Map<HTMLElement, Attached>();
const metricsProviders = new Map<HTMLElement, () => ScrollMetrics | null>();
let rafScan = 0;
let started = false;
let globalObs: MutationObserver | null = null;

function ensurePositioned(host: HTMLElement) {
  if (getComputedStyle(host).position === 'static') {
    host.style.position = 'relative';
  }
}

function scheduleUpdate(a: Attached) {
  requestAnimationFrame(() => {
    if (a.el.isConnected) update(a);
  });
}

/** 供外部组件（例如 xterm）主动刷新对应容器的滑块 */
export function refreshCustomScrollbar(el: HTMLElement) {
  const a = attached.get(el);
  if (a && a.el.isConnected) scheduleUpdate(a);
}

/** 注册虚拟滚动容器的真实滚动度量，返回注销函数 */
export function registerScrollMetrics(el: HTMLElement, provider: () => ScrollMetrics | null): () => void {
  metricsProviders.set(el, provider);
  refreshCustomScrollbar(el);
  return () => {
    if (metricsProviders.get(el) === provider) metricsProviders.delete(el);
  };
}

function update(a: Attached) {
  const { el, host, bar, thumb, anchorPane } = a;
  const hr = host.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const hostBorderRight = parseFloat(getComputedStyle(host).borderRightWidth) || 0;

  // 终端的滚动条贴整个终端面板的最右边缘（与窗口右边框齐平）；
  // 其他容器贴各自滚动视口的右边缘
  const top = anchorPane ? 0 : er.top - hr.top;
  const height = anchorPane ? hr.height : er.height;
  const right = (anchorPane ? hostBorderRight : hr.right - hostBorderRight - er.right) + BAR_INSET;
  bar.style.top = `${Math.round(top)}px`;
  bar.style.height = `${Math.max(0, Math.round(height))}px`;
  bar.style.right = `${Math.round(right)}px`;
  bar.style.width = `${BAR_WIDTH}px`;

  // xterm 6 用虚拟滚动，viewport.scrollHeight 恒等于 clientHeight，
  // 真实滚动范围由 TerminalPane 通过 registerScrollMetrics 提供
  const custom = metricsProviders.get(el)?.();
  const scrollHeight = custom ? custom.scrollHeight : el.scrollHeight;
  const clientHeight = custom ? custom.clientHeight : el.clientHeight;
  const maxScroll = custom ? custom.maxScroll : Math.max(0, scrollHeight - clientHeight);
  const scrollTop = custom ? custom.scrollTop : el.scrollTop;
  const barH = bar.clientHeight;
  if (maxScroll <= 1 || barH <= 0 || clientHeight <= 0) {
    bar.style.visibility = 'hidden';
    return;
  }
  bar.style.visibility = 'visible';
  const ratio = scrollHeight > 0 ? Math.min(1, clientHeight / scrollHeight) : 1;
  const thumbH = Math.max(MIN_THUMB, Math.min(barH, Math.round(barH * ratio)));
  const travel = Math.max(0, barH - thumbH);
  const thumbTop = Math.round(travel * Math.min(1, Math.max(0, scrollTop) / maxScroll));
  thumb.style.height = `${thumbH}px`;
  thumb.style.transform = `translateY(${thumbTop}px)`;
}

function bindDrag(a: Attached) {
  const { el, thumb } = a;
  thumb.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const custom = metricsProviders.get(el)?.();
    const startScroll = custom ? custom.scrollTop : el.scrollTop;
    const maxScroll = custom ? custom.maxScroll : el.scrollHeight - el.clientHeight;
    const travel = Math.max(1, a.bar.clientHeight - thumb.offsetHeight);
    thumb.classList.add('dragging');
    const onMove = (ev: PointerEvent) => {
      const next = startScroll + ((ev.clientY - startY) / travel) * maxScroll;
      if (custom?.setScrollTop) custom.setScrollTop(next);
      else el.scrollTop = next;
    };
    const onUp = () => {
      thumb.classList.remove('dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

function attach(el: HTMLElement) {
  if (attached.has(el) || el.dataset.csAttached === '1') return;
  const anchorPane = el.classList.contains('xterm-viewport');
  const host = (anchorPane ? el.closest('.terminal-host') : el.parentElement) as HTMLElement | null;
  if (!host || !host.isConnected) return;

  ensurePositioned(host);
  el.classList.add('cs-hidden');
  el.dataset.csAttached = '1';

  const bar = document.createElement('div');
  bar.className = 'cs-bar';
  bar.dataset.csBar = '1';
  const thumb = document.createElement('div');
  thumb.className = 'cs-thumb';
  bar.appendChild(thumb);
  host.appendChild(bar);

  const a: Attached = {
    el,
    host,
    bar,
    thumb,
    anchorPane,
    resizeObs: new ResizeObserver(() => scheduleUpdate(a)),
    mutationObs: new MutationObserver(() => scheduleUpdate(a)),
  };
  bindDrag(a);
  el.addEventListener('scroll', () => scheduleUpdate(a), { passive: true });
  a.resizeObs.observe(el);
  a.resizeObs.observe(host);
  a.mutationObs.observe(el, { childList: true, subtree: true, characterData: true });
  attached.set(el, a);
  update(a);
}

function detach(el: HTMLElement) {
  const a = attached.get(el);
  if (!a) return;
  a.resizeObs.disconnect();
  a.mutationObs.disconnect();
  a.bar.remove();
  el.classList.remove('cs-hidden');
  delete el.dataset.csAttached;
  attached.delete(el);
}

function scan() {
  rafScan = 0;
  // 清理已卸载的容器（终端锚点 host 是 .terminal-host，而 el.parentElement 是 .xterm，不能按父子关系判断）
  for (const el of [...attached.keys()]) {
    const a = attached.get(el)!;
    if (!el.isConnected || !a.host.isConnected) detach(el);
  }
  document.querySelectorAll<HTMLElement>(SCROLL_SELECTOR).forEach((el) => {
    if (!attached.has(el) && el.dataset.csAttached !== '1') attach(el);
  });
}

function scheduleScan() {
  if (rafScan || !started) return;
  rafScan = requestAnimationFrame(scan);
}

/** 启动自绘滚动条管理；返回清理函数 */
export function initCustomScrollbars(): () => void {
  if (started) return () => {};
  started = true;
  scan();
  globalObs = new MutationObserver(scheduleScan);
  globalObs.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', scheduleScan);
  return () => {
    started = false;
    globalObs?.disconnect();
    globalObs = null;
    window.removeEventListener('resize', scheduleScan);
    if (rafScan) cancelAnimationFrame(rafScan);
    for (const el of [...attached.keys()]) detach(el);
  };
}
