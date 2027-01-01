import { useEffect, useState } from 'react';
import type { SyncConflictChoice, Folder, SyncConflict } from '../types';

interface Props {
  conflicts: SyncConflict[];
  folders: Folder[];
  busy: boolean;
  error: string;
  onCancel: () => void;
  onSubmit: (decisions: Record<string, SyncConflictChoice>) => void;
}

const SESSION_FIELDS: Array<[string, string]> = [
  ['name', '名称'],
  ['ip', '主机'],
  ['port', '端口'],
  ['user', '用户'],
  ['authType', '认证方式'],
  ['keyPath', '密钥路径'],
  ['folderId', '所属分组'],
  ['note', '备注'],
  ['passwordSaved', '已存密码'],
  ['passphraseSaved', '已存口令'],
];

const FOLDER_FIELDS: Array<[string, string]> = [['name', '名称'], ['parentId', '上级分组']];

const KIND_LABEL: Record<SyncConflict['kind'], string> = {
  session: '会话',
  folder: '分组',
  credential: '凭据',
};

function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? '是' : '否';
  return String(v);
}

function sideFields(conflict: SyncConflict, side: 'base' | 'local' | 'remote', folders: Folder[]) {
  const obj = conflict[side];
  if (!obj) return null;
  if (conflict.kind === 'credential') {
    return obj.saved ? '已保存' : '未保存';
  }
  const fields = conflict.kind === 'folder' ? FOLDER_FIELDS : SESSION_FIELDS;
  return fields.map(([key, label]) => {
    const raw = obj[key];
    let value = formatValue(raw);
    if (key === 'folderId' || key === 'parentId') {
      const dir = folders.find((f) => f.id === raw);
      if (dir) value = dir.name;
    }
    return { label, value };
  });
}

function ConflictCard({
  conflict,
  folders,
  choice,
  onChoose,
}: {
  conflict: SyncConflict;
  folders: Folder[];
  choice: SyncConflictChoice | undefined;
  onChoose: (c: SyncConflictChoice) => void;
}) {
  const local = sideFields(conflict, 'local', folders);
  const remote = sideFields(conflict, 'remote', folders);
  const choices: Array<{ value: SyncConflictChoice; label: string }> =
    conflict.kind === 'credential'
      ? [
          { value: 'keepLocal', label: '保留本地凭据' },
          { value: 'keepRemote', label: '采用云端凭据' },
        ]
      : [
          { value: 'keepLocal', label: '保留本地' },
          { value: 'keepRemote', label: '采用云端' },
          { value: 'keepBoth', label: '两者都保留' },
        ];

  return (
    <div className="sync-conflict-item">
      <div className="sync-conflict-head">
        <span className={`sync-conflict-kind kind-${conflict.kind}`}>
          {KIND_LABEL[conflict.kind]}
        </span>
        <span className="sync-conflict-name">{conflict.name}</span>
        <span className="sync-conflict-type">
          {conflict.conflictType === 'delete-vs-edit' ? '一端删除 · 一端修改' : '两端都修改'}
        </span>
      </div>
      <div className="sync-conflict-sides">
        {(['local', 'remote'] as const).map((side) => {
          const data = side === 'local' ? local : remote;
          const other = side === 'local' ? remote : local;
          return (
            <div className="sync-conflict-side" key={side}>
              <div className="sync-conflict-side-title">{side === 'local' ? '本地版本' : '云端版本'}</div>
              {data === null ? (
                <div className="sync-conflict-deleted">已删除</div>
              ) : typeof data === 'string' ? (
                <div className="sync-conflict-cred">{data}</div>
              ) : (
                <div className="sync-conflict-fields">
                  {data.map((f, i) => {
                    const otherVal = Array.isArray(other) ? other[i]?.value : undefined;
                    return (
                      <div
                        className={`sync-conflict-row${f.value !== otherVal ? ' diff' : ''}`}
                        key={f.label}
                      >
                        <span className="sync-conflict-label">{f.label}</span>
                        <span className="sync-conflict-value">{f.value}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="sync-conflict-choices">
        {choices.map((c) => (
          <button
            type="button"
            key={c.value}
            className={`sync-conflict-choice${choice === c.value ? ' active' : ''}`}
            onClick={() => onChoose(c.value)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 云同步冲突人工裁决弹窗：逐条对比本地/云端差异，全部选择后继续同步 */
export function CloudConflictDialog({
  conflicts,
  folders,
  busy,
  error,
  onCancel,
  onSubmit,
}: Props) {
  const [decisions, setDecisions] = useState<Record<string, SyncConflictChoice>>({});

  // 云端在裁决期间又变化时，冲突清单会被替换，重置已选状态
  useEffect(() => {
    setDecisions({});
  }, [conflicts]);

  const allKinds = new Set(conflicts.map((c) => c.kind));
  const selectedCount = conflicts.filter((c) => decisions[c.key]).length;
  const ready = selectedCount === conflicts.length && conflicts.length > 0;

  const bulk = (choice: SyncConflictChoice) => {
    const next: Record<string, SyncConflictChoice> = {};
    for (const c of conflicts) {
      if (c.kind === 'credential' && choice === 'keepBoth') {
        next[c.key] = 'keepLocal';
      } else {
        next[c.key] = choice;
      }
    }
    setDecisions(next);
  };

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="modal sync-conflict-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>云同步冲突 · 人工裁决</span>
          <button className="modal-close" title="稍后处理" disabled={busy} onClick={onCancel}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <div className="modal-body sync-conflict-body">
          <div className="sync-conflict-tip">
            检测到 <b>{conflicts.length}</b> 处冲突，同步已暂停，本地与云端均未被覆盖。
            请逐条选择保留哪一方，确认后才会继续同步。
            {error && <div className="sync-conflict-error">{error}</div>}
          </div>
          <div className="sync-conflict-bulk">
            <span>批量设置：</span>
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => bulk('keepLocal')}>
              全部保留本地
            </button>
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => bulk('keepRemote')}>
              全部采用云端
            </button>
            {!(allKinds.size === 1 && allKinds.has('credential')) && (
              <button type="button" className="btn btn-xs" disabled={busy} onClick={() => bulk('keepBoth')}>
                全部保留两者
              </button>
            )}
          </div>
          <div className="sync-conflict-list">
            {conflicts.map((c) => (
              <ConflictCard
                key={c.key}
                conflict={c}
                folders={folders}
                choice={decisions[c.key]}
                onChoose={(choice) => setDecisions((prev) => ({ ...prev, [c.key]: choice }))}
              />
            ))}
          </div>
        </div>
        <div className="modal-foot">
          <span className="sync-conflict-progress">
            已选择 {selectedCount} / {conflicts.length}
          </span>
          <button className="btn" disabled={busy} onClick={onCancel}>
            稍后处理
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || !ready}
            onClick={() => onSubmit(decisions)}
          >
            {busy ? '同步中…' : '应用裁决并同步'}
          </button>
        </div>
      </div>
    </div>
  );
}
