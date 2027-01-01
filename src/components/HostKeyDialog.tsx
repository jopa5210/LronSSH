import { useState } from 'react';
import type { HostKeyCheck } from '../types';

interface Props {
  check: HostKeyCheck;
  /** 会话显示名，如「主业务节点 (10.10.10.181:22)」 */
  label: string;
  /** 用户决定：true=接受并保存，false=拒绝连接 */
  onDecision: (accept: boolean) => void;
}

/** 主机密钥确认弹窗（对齐 FinalShell 交互）：
 *  - 首次连接（new）：显示 SHA256 指纹，用户核对后「接受并保存」/「拒绝」
 *  - 密钥变更（changed）：红字告警，展示新旧指纹，防止中间人攻击
 */
export function HostKeyDialog({ check, label, onDecision }: Props) {
  const [busy, setBusy] = useState(false);
  const changed = check.status === 'changed';

  const decide = (accept: boolean) => {
    if (busy) return;
    setBusy(true);
    onDecision(accept);
  };

  return (
    <div className="modal-mask">
      <div className="modal" style={{ width: 500 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>{changed ? '主机密钥已变更' : '确认主机密钥'}</span>
          <button
            className="modal-close"
            title="拒绝连接"
            disabled={busy}
            onClick={() => decide(false)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.65 }}>
          {changed ? (
            <div className="hostkey-warn">
              服务器 <b>{label}</b> 的 SSH 主机密钥与本地已保存记录不一致。
              <br />
              可能是服务器重装导致密钥变更，也可能遭遇中间人攻击。请通过其他可信渠道核对指纹后再决定是否继续。
            </div>
          ) : (
            <div>
              首次连接到 <b>{label}</b>，请核对服务器主机密钥指纹，确认无误后接受并保存。
            </div>
          )}

          <div className="hostkey-card">
            <div className="hostkey-row">
              <span className="hostkey-k">主机</span>
              <span className="hostkey-v">{check.hostKey}</span>
            </div>
            <div className="hostkey-row">
              <span className="hostkey-k">密钥类型</span>
              <span className="hostkey-v">{check.current.keyType}</span>
            </div>
            <div className="hostkey-row">
              <span className="hostkey-k">指纹</span>
              <span className="hostkey-v hostkey-fp">{check.current.fingerprint}</span>
            </div>
            {changed && check.oldFingerprint && (
              <div className="hostkey-row">
                <span className="hostkey-k">旧指纹</span>
                <span className="hostkey-v hostkey-fp hostkey-old">{check.oldFingerprint}</span>
              </div>
            )}
          </div>
        </div>
        <div className="modal-foot">
          <button className="btn" disabled={busy} onClick={() => decide(false)}>
            拒绝连接
          </button>
          <button
            className={changed ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={busy}
            onClick={() => decide(true)}
          >
            {busy ? '处理中…' : changed ? '接受新密钥' : '接受并保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
