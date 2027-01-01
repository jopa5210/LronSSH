/** 主机密钥确认队列：同一时刻只弹一个框，串行处理多标签并发连接 */

import { useCallback, useRef, useState } from 'react';
import { checkHostKey, isTauri, trustHostKey } from './api';
import { errText } from './errors';
import { sessionLabel } from './format';
import type { HostKeyCheck, Session } from './types';

export interface HostKeyPrompt {
  check: HostKeyCheck;
  label: string;
  seq: number;
}

interface Params {
  sessions: Session[];
  flash: (msg: string) => void;
}

export function useHostKeyApproval({ sessions, flash }: Params) {
  const [prompt, setPrompt] = useState<HostKeyPrompt | null>(null);
  const queue = useRef<Array<{ check: HostKeyCheck; label: string; resolve: (ok: boolean) => void }>>([]);
  const active = useRef(false);
  const seq = useRef(0);
  const resolveRef = useRef<((ok: boolean) => void) | null>(null);

  /** 串行弹出下一个待确认的主机密钥 */
  const pump = useCallback(() => {
    if (active.current) return;
    const next = queue.current.shift();
    if (!next) return;
    active.current = true;
    seq.current += 1;
    setPrompt({ check: next.check, label: next.label, seq: seq.current });
    // 把决策回传与当前弹窗绑定
    resolveRef.current = next.resolve;
  }, []);

  /** 用户对当前主机密钥弹窗做出决定 */
  const decide = async (accept: boolean) => {
    const current = prompt;
    const resolve = resolveRef.current;
    if (!current || !resolve) return;
    let trusted = accept;
    if (accept) {
      try {
        await trustHostKey(current.check.hostKey, current.check.current.pubkeyLine);
      } catch (e) {
        flash(`保存主机密钥失败：${errText(e)}`);
        trusted = false;
      }
    }
    active.current = false;
    resolveRef.current = null;
    setPrompt(null);
    resolve(trusted);
    // 接受后，队列中同一主机的并发重复请求（StrictMode 双挂载等）直接放行，不再重复弹窗
    if (trusted) {
      queue.current = queue.current.filter((item) => {
        if (item.check.hostKey === current.check.hostKey) {
          item.resolve(true);
          return false;
        }
        return true;
      });
    }
    pump();
  };

  /** TerminalPane 建连前调用：探测远端主机密钥，首次/变更时弹窗等待用户确认 */
  const authorize = useCallback(async (sessionId: string): Promise<boolean> => {
    if (!isTauri) return true;
    let check: HostKeyCheck;
    try {
      check = await checkHostKey(sessionId);
    } catch (e) {
      flash(errText(e));
      return false;
    }
    if (check.status === 'known') return true;
    const s = sessions.find((x) => x.id === sessionId);
    const label = s ? `${sessionLabel(s)} (${s.ip}:${s.port})` : sessionId;
    return new Promise<boolean>((resolve) => {
      queue.current.push({ check, label, resolve });
      pump();
    });
  }, [sessions, pump, flash]);

  return { prompt, decide, authorize };
}
