import { useState } from 'react';
import { deleteCredential, loadSessions, pickPrivateKey, saveSessions, setCredential, testConnection } from '../api';
import type { Session } from '../types';
import { NAME_MAX, clampName } from '../limits';
import { errText } from '../errors';

interface Props {
  mode: 'new' | 'edit';
  session?: Session;
  /** 新建时归属的文件夹 id（由终端选择框里的选中目录决定） */
  folderId?: string | null;
  onCancel: () => void;
  onSaved: (saved: Session, notice?: string) => void;
}

let idSeq = 0;
function newSessionId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `s-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `s-${Date.now().toString(36)}${(idSeq++).toString(36)}`;
}

export function SessionDialog({ mode, session, folderId, onCancel, onSaved }: Props) {
  const [name, setName] = useState(session?.name ?? '');
  // 用户是否手动填过名称；没填过时名称跟随 IP/主机 自动填充
  const [nameTouched, setNameTouched] = useState(Boolean(session?.name?.trim()));
  const [ip, setIp] = useState(session?.ip ?? '');
  const [port, setPort] = useState(String(session?.port ?? 22));
  const [user, setUser] = useState(session?.user ?? 'root');
  // 新建默认使用密码登录；仅编辑已有公钥连接时才是公钥
  const [authType, setAuthType] = useState<'key' | 'password'>(
    session?.authType === 'key' ? 'key' : 'password',
  );
  const [keyPath, setKeyPath] = useState(session?.keyPath ?? '');
  const [passphrase, setPassphrase] = useState('');
  const [password, setPassword] = useState('');
  // 新建默认勾选记住密码；编辑已有连接时保持原状态
  const [rememberPassword, setRememberPassword] = useState(
    session ? Boolean(session.passwordSaved) : true,
  );
  const [note, setNote] = useState(session?.note ?? '');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState('');

  const buildSession = (): Session => {
    const trimmedIp = ip.trim();
    const p = Number(port);
    if (!trimmedIp) throw new Error('请填写主机 IP 或域名');
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('端口需为 1–65535 的整数');
    if (!user.trim()) throw new Error('请填写登录用户名');
    if (authType === 'key' && !keyPath.trim()) throw new Error('请上传私钥文件');
    return {
      id: session?.id ?? newSessionId(),
      ip: trimmedIp,
      name: clampName(name) || clampName(trimmedIp),
      user: user.trim(),
      port: p,
      osHint: session?.osHint,
      nic: session?.nic,
      note: note.trim() || undefined,
      authType,
      keyPath: authType === 'key' ? keyPath.trim() : undefined,
      passwordSaved:
        authType === 'password'
          ? rememberPassword && (Boolean(password) || Boolean(session?.passwordSaved))
          : false,
      passphraseSaved:
        authType === 'key'
          ? Boolean(passphrase) || Boolean(session?.passphraseSaved)
          : false,
      // 新建时落在选择框里选中的目录；编辑时保持原目录不变
      folderId: mode === 'new' ? (folderId ?? undefined) : (session?.folderId ?? undefined),
    };
  };

  const handlePickKey = async () => {
    setError('');
    try {
      const path = await pickPrivateKey();
      if (path) {
        setKeyPath(path);
        setResult(null);
      }
    } catch (e) {
      setError(errText(e));
    }
  };

  const handleTest = async () => {
    setError('');
    setResult(null);
    try {
      const draft = buildSession();
      setTesting(true);
      const msg = await testConnection(draft, password || undefined, passphrase || undefined);
      setResult({ ok: true, text: msg });
    } catch (e) {
      setResult({ ok: false, text: errText(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setError('');
    let draft: Session;
    try {
      draft = buildSession();
    } catch (e) {
      setError(errText(e));
      return;
    }
    if (
      authType === 'password' &&
      rememberPassword &&
      !password &&
      !draft.passwordSaved
    ) {
      setError('已勾选「记住密码」，请先输入登录密码');
      return;
    }
    setSaving(true);
    try {
      const list = await loadSessions();
      const exists = list.some((s) => s.id === draft.id);
      const next = exists ? list.map((s) => (s.id === draft.id ? draft : s)) : [...list, draft];
      await saveSessions(next);

      const warnings: string[] = [];
      if (authType === 'password') {
        if (rememberPassword) {
          // 勾选记住密码：填入新密码时加密保存，留空则保留原有已保存凭据
          if (password) {
            const w = await setCredential(draft.id, 'password', password);
            if (w) warnings.push(w);
          }
        } else {
          // 未勾选：不保存密码，并清除此前可能保存过的凭据
          await deleteCredential(draft.id, 'password');
        }
        if (session?.passphraseSaved) await deleteCredential(draft.id, 'passphrase');
      } else {
        if (passphrase) {
          const w = await setCredential(draft.id, 'passphrase', passphrase);
          if (w) warnings.push(w);
        }
        if (session?.passwordSaved) await deleteCredential(draft.id, 'password');
      }
      onSaved(draft, warnings[0]);
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-mask">
      <div className="modal">
        <div className="modal-head">
          <span>{mode === 'new' ? '新建 SSH 连接' : '编辑 SSH 连接'}</span>
          <button className="modal-close" title="关闭" onClick={onCancel}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="modal-body">
          <div className="form-row">
            <label className="form-label">名称</label>
            <div className="form-name-wrap">
              <input
                className="form-input"
                value={name}
                maxLength={NAME_MAX}
                onChange={(e) => {
                  const v = e.target.value;
                  setName(v);
                  setNameTouched(v.trim().length > 0);
                }}
                placeholder="显示在标签上的名称，留空则跟随 IP/主机"
                title={`最多 ${NAME_MAX} 个字符`}
                autoFocus
              />
              <span className="form-name-count" aria-hidden="true">
                {Array.from(name).length}/{NAME_MAX}
              </span>
            </div>
          </div>
          <div className="form-row">
            <label className="form-label">IP / 主机</label>
            <input
              className="form-input"
              value={ip}
              onChange={(e) => {
                const v = e.target.value;
                setIp(v);
                // 名称自动跟随 IP/主机时同样受长度上限约束
                if (!nameTouched) setName(clampName(v));
              }}
              placeholder="例如 10.10.10.181 或 host.example.com"
            />
            <label className="form-label form-label-inline">端口</label>
            <input
              className="form-input form-input-port"
              value={port}
              onChange={(e) => setPort(e.target.value)}
              inputMode="numeric"
            />
          </div>
          <div className="form-row">
            <label className="form-label">用户名</label>
            <input
              className="form-input"
              value={user}
              onChange={(e) => setUser(e.target.value)}
              placeholder="root"
            />
          </div>
          <div className="form-row">
            <label className="form-label">认证方式</label>
            <div className="form-radios">
              <label className="radio">
                <input
                  type="radio"
                  name="authType"
                  checked={authType === 'password'}
                  onChange={() => setAuthType('password')}
                />
                密码
              </label>
              <label className="radio">
                <input
                  type="radio"
                  name="authType"
                  checked={authType === 'key'}
                  onChange={() => setAuthType('key')}
                />
                公钥
              </label>
            </div>
          </div>
          {authType === 'password' ? (
            <>
              <div className="form-row">
                <label className="form-label">登录密码</label>
                <input
                  className="form-input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={session?.passwordSaved ? '已保存到本地加密文件，留空保持不变' : '输入登录密码'}
                />
              </div>
              <div className="form-row" style={{ marginTop: -6 }}>
                <span className="form-label" />
                <label className="vault-check">
                  <input
                    type="checkbox"
                    checked={rememberPassword}
                    onChange={(e) => {
                      setRememberPassword(e.target.checked);
                      setError('');
                    }}
                  />
                  <span>记住密码（加密保存到本地加密文件）</span>
                </label>
              </div>
            </>
          ) : (
            <>
              <div className="form-row">
                <label className="form-label">私钥</label>
                <input
                  className="form-input"
                  value={keyPath}
                  readOnly
                  title={keyPath || undefined}
                  placeholder="未选择私钥文件"
                />
                <button type="button" className="btn btn-upload" onClick={handlePickKey}>
                  {keyPath ? '重新上传' : '上传私钥'}
                </button>
              </div>
              <div className="form-row">
                <label className="form-label">私钥口令</label>
                <input
                  className="form-input"
                  type="password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder={session?.passphraseSaved ? '已保存到本地加密文件，留空保持不变' : '无私钥口令时留空'}
                />
              </div>
            </>
          )}
          <div className="form-row">
            <label className="form-label">备注</label>
            <input
              className="form-input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="可选，仅在鼠标悬停时显示"
            />
          </div>
          {error && <div className="form-error">{error}</div>}
          {result && (
            <div className={`form-result ${result.ok ? 'ok' : 'fail'}`}>{result.text}</div>
          )}
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={handleTest} disabled={testing || saving}>
            {testing ? '测试中…' : '测试连接'}
          </button>
          <div style={{ flex: 1 }} />
          <button className="btn" onClick={onCancel} disabled={saving}>
            取消
          </button>
          <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
