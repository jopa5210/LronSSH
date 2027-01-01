import { useCallback, useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { connectSession, disconnectSession, nextConnId, readClipboardText, resizeSession, writeClipboardText, writeSession } from '../api';
import { toXtermTheme, type AppearanceSettings } from '../settings';
import { ERROR_CODE, errText, parseIpcError } from '../errors';
import { registerScrollMetrics } from '../customScrollbar';

interface Props {
  sessionId: string;
  /** 是否为当前可见标签；由隐藏切回可见时重新适配终端尺寸 */
  visible?: boolean;
  /** 第二个参数固定为本次连接的 sessionId，避免多标签常驻时回调闭包串台 */
  onStateChange?: (state: string, sessionId: string) => void;
  /** 右键标签触发重连时递增；变化时在当前终端实例内断开旧连接并用新代次重连 */
  reconnectSeq?: number;
  /** 建连前先做主机密钥校验并返回是否允许连接（首次确认 / 密钥变更） */
  onAuthorizeHostKey?: (sessionId: string) => Promise<boolean>;
  /** 外观设置（配色 / 字号 / 字体 / 光标），即时生效 */
  appearance?: AppearanceSettings;
  /** 终端回滚行数（新建终端实例时生效） */
  scrollback?: number;
  /** 左键选中即复制、右键点击粘贴（X11/PuTTY 风格），即时生效 */
  mouseCopyPaste?: boolean;
  /** 密码认证失败时请求弹出密码输入窗；retry 返回「是否勾选记住密码且建连成功」 */
  onNeedPassword?: (
    sessionId: string,
    message: string,
    retry: (password: string, remember: boolean) => Promise<boolean>,
  ) => void;
}

export function TerminalPane({ sessionId, visible = true, onStateChange, reconnectSeq = 0, onAuthorizeHostKey, appearance, scrollback = 5000, mouseCopyPaste = true, onNeedPassword }: Props) {
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const mouseCopyPasteRef = useRef(mouseCopyPaste);
  mouseCopyPasteRef.current = mouseCopyPaste;
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastSize = useRef({ cols: 0, rows: 0 });
  const fitTimer = useRef<number | null>(null);
  const onStateRef = useRef(onStateChange);
  onStateRef.current = onStateChange;
  const authorizeRef = useRef(onAuthorizeHostKey);
  authorizeRef.current = onAuthorizeHostKey;
  const needPasswordRef = useRef(onNeedPassword);
  needPasswordRef.current = onNeedPassword;
  /** 当前挂载实例的连接代次；每次 useEffect 重新分配，杜绝孤儿连接串台 */
  const connIdRef = useRef(0);
  /** 组件是否仍挂载：卸载后旧连接的迟到状态回调一律忽略，避免覆盖新连接状态 */
  const aliveRef = useRef(true);
  /** 已处理的重连序号，避免首次挂载或重复渲染时误触发重连 */
  const lastReconnectSeqRef = useRef(reconnectSeq);

  const doFit = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const host = hostRef.current;
    if (!term || !fit || !host) return;
    // 标签隐藏时容器尺寸为 0，跳过 fit，避免把后端 PTY 尺寸压成 0
    if (host.clientWidth < 10 || host.clientHeight < 10) return;
    try {
      fit.fit();
      if (term.cols !== lastSize.current.cols || term.rows !== lastSize.current.rows) {
        lastSize.current = { cols: term.cols, rows: term.rows };
        resizeSession(sessionId, connIdRef.current, term.cols, term.rows);
      }
    } catch {
      /* ignore */
    }
  }, [sessionId]);

  /** 建连前先做主机密钥授权，用户拒绝则不发起连接；通过后才 connectSession。
   *  password / rememberPassword 由登录密码弹窗提供，首次建连不传。 */
  const runConnect = useCallback(
    (
      connId: number,
      term: Terminal,
      isAlive: () => boolean,
      failPrefix: string,
      password?: string,
      rememberPassword = false,
    ): Promise<boolean> =>
      (async () => {
        const authorize = authorizeRef.current;
        if (authorize) {
          let allowed = false;
          try {
            allowed = await authorize(sessionId);
          } catch (e) {
            term.write(`\x1b[31m主机密钥校验失败: ${errText(e)}\x1b[0m\r\n`);
            onStateRef.current?.('error', sessionId);
            return false;
          }
          if (!isAlive() || connIdRef.current !== connId) return false;
          if (!allowed) {
            term.write('\x1b[33m已拒绝主机密钥，连接取消\x1b[0m\r\n');
            onStateRef.current?.('error', sessionId);
            return false;
          }
        }
        try {
          await connectSession(
            sessionId,
            connId,
            (chunk) => {
              if (isAlive() && connIdRef.current === connId) term.write(chunk);
            },
            (state) => {
              if (isAlive() && connIdRef.current === connId) onStateRef.current?.(state, sessionId);
            },
            term.cols,
            term.rows,
            password,
            rememberPassword,
          );
          return rememberPassword;
        } catch (err) {
          if (!isAlive() || connIdRef.current !== connId) return false;
          const { code, message } = parseIpcError(err);
          if (code === ERROR_CODE.AUTH_PASSWORD_REQUIRED) {
            term.write(`\x1b[33m${message}\x1b[0m\r\n`);
            onStateRef.current?.('error', sessionId);
            needPasswordRef.current?.(sessionId, message, (pw, remember) =>
              runConnect(connId, term, isAlive, failPrefix, pw, remember),
            );
            return false;
          }
          term.write(`\x1b[31m${failPrefix}: ${message}\x1b[0m\r\n`);
          onStateRef.current?.('error', sessionId);
          return false;
        }
      })(),
    [sessionId],
  );

  const establishConnection = useCallback(
    (connId: number, term: Terminal, isAlive: () => boolean, failPrefix: string) => {
      void runConnect(connId, term, isAlive, failPrefix);
    },
    [runConnect],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    aliveRef.current = true;
    let disposed = false;
    const a = appearanceRef.current;
    const term = new Terminal({
      fontFamily: a?.fontFamily ?? '"SFMono-Regular", Menlo, Consolas, monospace',
      fontSize: a?.fontSize ?? 13,
      lineHeight: 1.25,
      cursorBlink: a?.cursorBlink ?? true,
      cursorStyle: a?.cursorStyle ?? 'block',
      scrollback,
      // 配合 FitAddon 预留 8px 右侧安全宽度（默认 14px），与终端画布右侧留白共同形成内容区到右边框的间距
      overviewRuler: { width: 8 },
      theme: toXtermTheme(a?.colors ?? {
        background: '#ffffff', foreground: '#202626', cursor: '#1d5b53', selectionBackground: '#dcece8',
        black: '#202626', red: '#c0392b', green: '#1d7a5f', yellow: '#9a7d1a',
        blue: '#1c5fa8', magenta: '#8e44ad', cyan: '#1d7a8c', white: '#e6eaea',
        brightBlack: '#687272', brightRed: '#e06c75', brightGreen: '#28a880', brightYellow: '#d2a23a',
        brightBlue: '#4f9d92', brightMagenta: '#a55ac0', brightCyan: '#2aa3b8', brightWhite: '#ffffff',
      }),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // FitAddon 以 term.open 容器的宽度为准计算列数；用独立画布容器承载右侧留白，
    // 避免父级 padding 被忽略导致终端文字顶到窗口右边框
    const canvas = canvasRef.current ?? host;
    term.open(canvas);
    termRef.current = term;
    fitRef.current = fit;

    // xterm 6 用虚拟滚动：viewport.scrollHeight 恒等于 clientHeight，
    // 真实滚动范围要从 buffer.active.baseY / viewportY 计算，滑块高度才会随输出行数变化
    const viewport = canvas.querySelector<HTMLElement>('.xterm-viewport');
    const unregisterMetrics = viewport
      ? registerScrollMetrics(viewport, () => {
          const buf = term.buffer.active;
          const screen = canvas.querySelector<HTMLElement>('.xterm-screen');
          const rows = Math.max(1, term.rows);
          const cellH = screen && screen.offsetHeight > 0 ? screen.offsetHeight / rows : 17;
          const viewH = rows * cellH;
          const maxScroll = buf.baseY * cellH;
          // viewportY 是视口顶部在 buffer 中的行号：0=最顶，baseY=最底，
          // 与常规 scrollTop 方向一致（向下滚动时 viewportY 增大，滑块向下移动）
          const scrollTop = Math.max(0, Math.min(maxScroll, buf.viewportY * cellH));
          return {
            scrollTop,
            maxScroll,
            scrollHeight: viewH + maxScroll,
            clientHeight: viewH,
            setScrollTop: (value: number) => {
              const line = Math.round(value / cellH);
              term.scrollToLine(Math.max(0, Math.min(buf.baseY, line)));
            },
          };
        })
      : () => {};

    // 终端滚动或渲染时主动通知自绘滑块刷新（避免 WKWebView 下 overflow:hidden 的 scroll 事件缺失）
    const notifyScroll = () => viewport?.dispatchEvent(new Event('scroll'));
    const scrollDisp = term.onScroll(notifyScroll);
    const renderDisp = term.onRender(notifyScroll);

    // 窗口缩放（双击标题栏放大/还原、拖拽分栏）时尺寸每帧都在变：
    // 若每次 resize 都立刻 fit + 通知后端，xterm 重排和 IPC 会堵住主线程，整个界面跟着卡。
    // 这里改为「静止后再适配」：缩放动画期间终端只随容器拉伸，停稳 90ms 后统一 fit 一次。
    const scheduleFit = () => {
      if (fitTimer.current !== null) window.clearTimeout(fitTimer.current);
      fitTimer.current = window.setTimeout(() => {
        fitTimer.current = null;
        requestAnimationFrame(() => {
          if (!disposed) doFit();
        });
      }, 90);
    };
    doFit();
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(host);

    const connId = nextConnId();
    connIdRef.current = connId;
    establishConnection(connId, term, () => !disposed, '连接失败');

    term.onData((data) => {
      // 读实时代次：右键重连后 connIdRef 会更新，不能用主 effect 捕获的旧 connId
      writeSession(sessionId, connIdRef.current, data);
    });

    // 左键选中即复制（X11/PuTTY 风格）：拖选 / 双击选词 / 三击选行结束松手时写入剪贴板
    // 挂在 document 上，确保 xterm 的 document mouseup 选区更新完成后再读取
    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0 || !mouseCopyPasteRef.current) return;
      const target = e.target as Node | null;
      if (!target || !host.contains(target)) return;
      if (term.hasSelection()) {
        const text = term.getSelection();
        if (text) void writeClipboardText(text);
      }
    };
    // 右键点击直接粘贴剪贴板内容（main.tsx 已全局阻止浏览器原生右键菜单）
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      if (!mouseCopyPasteRef.current) return;
      void readClipboardText().then((text) => {
        if (text && !disposed) term.paste(text);
      });
    };
    document.addEventListener('mouseup', onMouseUp);
    host.addEventListener('contextmenu', onContextMenu);

    return () => {
      disposed = true;
      document.removeEventListener('mouseup', onMouseUp);
      host.removeEventListener('contextmenu', onContextMenu);
      aliveRef.current = false;
      observer.disconnect();
      unregisterMetrics();
      scrollDisp.dispose();
      renderDisp.dispose();
      if (fitTimer.current !== null) window.clearTimeout(fitTimer.current);
      disconnectSession(sessionId, connId);
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [sessionId, doFit, establishConnection]);

  // 右键标签触发重连：断开旧代次连接，分配新代次在原终端实例上重新建连，
  // 不清空终端历史。只有 reconnectSeq 真正变化时才执行。
  useEffect(() => {
    if (reconnectSeq === lastReconnectSeqRef.current) return;
    lastReconnectSeqRef.current = reconnectSeq;
    const term = termRef.current;
    if (!term) return;
    const oldConnId = connIdRef.current;
    disconnectSession(sessionId, oldConnId);
    const connId = nextConnId();
    connIdRef.current = connId;
    term.write('\x1b[33m正在重新连接…\x1b[0m\r\n');
    establishConnection(connId, term, () => aliveRef.current, '重连失败');
  }, [reconnectSeq, sessionId, establishConnection]);

  // 外观设置变化时即时应用到已存在的终端实例，无需重连
  useEffect(() => {
    const term = termRef.current;
    if (!term || !appearance) return;
    term.options.theme = toXtermTheme(appearance.colors);
    term.options.fontSize = appearance.fontSize;
    term.options.fontFamily = appearance.fontFamily;
    term.options.cursorStyle = appearance.cursorStyle;
    term.options.cursorBlink = appearance.cursorBlink;
    term.refresh(0, term.rows - 1);
    const id = requestAnimationFrame(() => doFit());
    return () => cancelAnimationFrame(id);
  }, [appearance, doFit]);

  // 标签由隐藏切回可见时立即重新适配尺寸（ResizeObserver 也会兜底，但这里更快）
  useEffect(() => {
    if (!visible) return;
    const id = requestAnimationFrame(() => doFit());
    return () => cancelAnimationFrame(id);
  }, [visible, doFit]);

  return (
    <div className="terminal-host" ref={hostRef} style={{ display: visible ? 'block' : 'none' }}>
      <div className="terminal-canvas" ref={canvasRef} />
    </div>
  );
}
