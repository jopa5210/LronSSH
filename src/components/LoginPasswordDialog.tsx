import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

interface Props {
  /** 目标主机，如 root@10.10.10.181:22 */
  label: string;
  /** 认证失败原因 */
  message: string;
  onSubmit: (password: string, remember: boolean) => void;
  onCancel: () => void;
}

/** SSH 密码认证失败时的即时输入弹窗；「记住密码」默认不勾选 */
export function LoginPasswordDialog({ label, message, onSubmit, onCancel }: Props) {
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = () => {
    if (!password) {
      setError('请输入登录密码');
      inputRef.current?.focus();
      return;
    }
    onSubmit(password, remember);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="modal-mask vault-mask">
      <div
        className="modal"
        style={{ width: 380 }}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <span>输入登录密码</span>
          <button className="modal-close" title="关闭" onClick={onCancel}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="modal-body">
          <p className="vault-notice">{message}</p>
          <p className="vault-hint">{label}</p>
          <label className="vault-field">
            <span>登录密码</span>
            <input
              ref={inputRef}
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(e) => {
                setPassword(e.target.value);
                setError('');
              }}
              placeholder="请输入 SSH 登录密码"
            />
          </label>
          <label className="vault-check">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>记住密码（加密保存到本地）</span>
          </label>
          {error && <div className="vault-error">{error}</div>}
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onCancel}>取消</button>
          <button className="btn btn-primary" onClick={submit}>连接</button>
        </div>
      </div>
    </div>
  );
}
