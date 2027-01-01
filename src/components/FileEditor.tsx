import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { setEditorDirty, sftpFileStat, sftpReadText, sftpWriteText } from '../api';
import { errText } from '../errors';
import type { RemoteFileStat } from '../types';

/** 远端变更轮询间隔（毫秒） */
const REMOTE_POLL_MS = 4000;

interface RemoteAlert {
  kind: 'modified' | 'deleted';
  /** 远端最新内容（modified 时有值） */
  remoteText?: string;
  /** 远端最新 stat（modified 时有值） */
  stat?: RemoteFileStat;
}

function statSig(stat: RemoteFileStat): string {
  return `${stat.mtime ?? 'none'}:${stat.size}`;
}

export interface FileEditorProps {
  sessionId: string;
  path: string;
  fileName: string;
  onClose: () => void;
  onSaved: () => void;
}

type LineKind = 'same' | 'mod' | 'add';

interface DiffResult {
  kinds: LineKind[];
  /** 修改行对应的原始行文本，用于计算「改动词」区间 */
  baseForMod: Record<number, string>;
  added: number;
  modified: number;
  removed: number;
}

interface MatchRange {
  start: number;
  end: number;
}

/** 语言标签（按扩展名） */
function langOf(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    conf: 'conf', cfg: 'conf', ini: 'ini', properties: 'ini', env: 'env',
    json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml',
    sh: 'shell', bash: 'shell', zsh: 'shell', py: 'python', js: 'javascript',
    ts: 'typescript', jsx: 'javascript', tsx: 'typescript', css: 'css',
    html: 'html', htm: 'html', md: 'markdown', sql: 'sql', log: 'log',
    txt: 'text', csv: 'csv', php: 'php', go: 'go', rs: 'rust', c: 'c',
    h: 'c', cpp: 'cpp', hpp: 'cpp', java: 'java', rb: 'ruby', lua: 'lua',
  };
  return map[ext] || (name.startsWith('.') ? 'dotfile' : 'text');
}

/** 各语言关键字集合（轻量语法着色） */
const KEYWORDS: Record<string, Set<string>> = {
  shell: new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac', 'function', 'return', 'export', 'local', 'source', 'set', 'exit', 'echo']),
  python: new Set(['def', 'class', 'return', 'if', 'elif', 'else', 'for', 'in', 'while', 'try', 'except', 'finally', 'with', 'as', 'import', 'from', 'pass', 'break', 'continue', 'lambda', 'yield', 'True', 'False', 'None', 'and', 'or', 'not']),
  javascript: new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'new', 'import', 'export', 'from', 'default', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'typeof', 'true', 'false', 'null', 'undefined']),
  typescript: new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'class', 'interface', 'type', 'new', 'import', 'export', 'from', 'default', 'async', 'await', 'try', 'catch', 'public', 'private', 'readonly', 'extends', 'implements', 'true', 'false', 'null', 'undefined']),
  json: new Set(['true', 'false', 'null']),
  sql: new Set(['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'ON', 'GROUP', 'BY', 'ORDER', 'LIMIT', 'AND', 'OR', 'NOT', 'NULL', 'PRIMARY', 'KEY']),
  rust: new Set(['fn', 'let', 'mut', 'pub', 'struct', 'enum', 'impl', 'trait', 'use', 'mod', 'match', 'if', 'else', 'for', 'while', 'loop', 'return', 'async', 'await', 'true', 'false', 'self', 'Self']),
  go: new Set(['func', 'var', 'const', 'type', 'struct', 'interface', 'package', 'import', 'if', 'else', 'for', 'range', 'return', 'defer', 'go', 'chan', 'map', 'true', 'false', 'nil']),
  conf: new Set(['server', 'location', 'listen', 'server_name', 'include', 'root', 'index', 'proxy_pass', 'proxy_set_header', 'user', 'worker_processes', 'events', 'http', 'upstream', 'ssl_certificate', 'ssl_certificate_key']),
};

/** 行级 diff：公共前缀/后缀 + 中间区 LCS（≤1500 行精确，超过则按多重集快速匹配） */
function computeDiff(original: string, current: string): DiffResult {
  const base = original.split('\n');
  const cur = current.split('\n');
  const m = base.length;
  const n = cur.length;
  const kinds: LineKind[] = new Array(n).fill('same');
  const baseForMod: Record<number, string> = {};
  let added = 0;
  let modified = 0;
  let removed = 0;

  let start = 0;
  while (start < m && start < n && base[start] === cur[start]) start++;
  let endB = m;
  let endC = n;
  while (endB > start && endC > start && base[endB - 1] === cur[endC - 1]) {
    endB--;
    endC--;
  }

  const bMid = base.slice(start, endB);
  const cMid = cur.slice(start, endC);
  const bm = bMid.length;
  const cn = cMid.length;

  // ops: '=' 相同 | '-' 删除 | '+' 新增
  const ops: Array<{ op: '=' | '-' | '+'; line: string }> = [];

  if (bm * cn <= 2_250_000) {
    // 完整 LCS DP
    const dp = new Int32Array((bm + 1) * (cn + 1));
    const stride = cn + 1;
    for (let i = bm - 1; i >= 0; i--) {
      for (let j = cn - 1; j >= 0; j--) {
        dp[i * stride + j] = bMid[i] === cMid[j]
          ? dp[(i + 1) * stride + (j + 1)] + 1
          : Math.max(dp[(i + 1) * stride + j], dp[i * stride + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < bm && j < cn) {
      if (bMid[i] === cMid[j]) {
        ops.push({ op: '=', line: cMid[j] });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ op: '-', line: bMid[i] });
        i++;
      } else {
        ops.push({ op: '+', line: cMid[j] });
        j++;
      }
    }
    while (i < bm) ops.push({ op: '-', line: bMid[i++] });
    while (j < cn) ops.push({ op: '+', line: cMid[j++] });
  } else {
    // 超大文件：用行多重集快速匹配，O(n)
    const pool = new Map<string, number>();
    for (const line of bMid) pool.set(line, (pool.get(line) || 0) + 1);
    for (const line of cMid) {
      const left = pool.get(line) || 0;
      if (left > 0) {
        pool.set(line, left - 1);
        ops.push({ op: '=', line });
      } else {
        ops.push({ op: '+', line });
      }
    }
    for (const [line, count] of pool) {
      for (let k = 0; k < count; k++) ops.push({ op: '-', line });
    }
  }

  // 把连续的 '-' 与 '+' 合并为修改对：配对数 = min(dels, adds)，剩余为纯删除/纯新增
  let cursor = start;
  let k = 0;
  while (k < ops.length) {
    if (ops[k].op === '=') {
      k++;
      cursor++;
      continue;
    }
    const dels: string[] = [];
    const adds: string[] = [];
    while (k < ops.length && ops[k].op !== '=') {
      if (ops[k].op === '-') dels.push(ops[k].line);
      else adds.push(ops[k].line);
      k++;
    }
    const pairs = Math.min(dels.length, adds.length);
    for (let p = 0; p < pairs; p++) {
      kinds[cursor] = 'mod';
      baseForMod[cursor] = dels[p];
      modified++;
      cursor++;
    }
    for (let p = pairs; p < adds.length; p++) {
      kinds[cursor] = 'add';
      added++;
      cursor++;
    }
    removed += dels.length - pairs;
  }
  return { kinds, baseForMod, added, modified, removed };
}

/** 计算修改行的「变化片段」区间（最长公共前缀 + 后缀之外） */
function changedRange(base: string, cur: string): MatchRange | null {
  if (base === cur) return null;
  let pre = 0;
  const minLen = Math.min(base.length, cur.length);
  while (pre < minLen && base[pre] === cur[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && base[base.length - 1 - suf] === cur[cur.length - 1 - suf]) suf++;
  const start = pre;
  const end = cur.length - suf;
  return end > start ? { start, end } : null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 在全文范围内查找所有匹配（供匹配计数与当前匹配跳转） */
function findMatches(text: string, query: string, cs: boolean, regex: boolean, whole: boolean): MatchRange[] {
  if (!query) return [];
  let re: RegExp;
  try {
    const body = regex ? query : escapeRegExp(query);
    const wrapped = whole ? `\\b(?:${body})\\b` : body;
    re = new RegExp(wrapped, cs ? 'g' : 'gi');
  } catch {
    return [];
  }
  const out: MatchRange[] = [];
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = re.exec(text)) !== null && guard++ < 20000) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

interface TokenSpan {
  start: number;
  end: number;
  cls: string;
}

/** 轻量语法着色：注释 / 字符串 / 关键字 / 数字 / 变量 */
function tokenize(line: string, lang: string): TokenSpan[] {
  if (!line) return [];
  const spans: TokenSpan[] = [];
  const kw = KEYWORDS[lang];
  const commentStart = lang === 'javascript' || lang === 'typescript' || lang === 'css' ? '//' : '#';
  const re = new RegExp(
    `(${escapeRegExp(commentStart)}.*$)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\\`(?:\\\\.|[^\`\\\\])*\\\`)|(\\b\\d+(?:\\.\\d+)?\\b)|(\\$[A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)`,
    'g',
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    let cls = '';
    if (m[1]) cls = 'fe-tok-comment';
    else if (m[2]) cls = 'fe-tok-string';
    else if (m[3]) cls = 'fe-tok-number';
    else if (m[4]) cls = 'fe-tok-var';
    else if (m[5] && kw?.has(m[5])) cls = 'fe-tok-keyword';
    if (cls) spans.push({ start: m.index, end: m.index + m[0].length, cls });
  }
  return spans;
}

/** 渲染一行代码：把语法着色、改动词高亮、查找匹配叠加到同一组原子片段上 */
function renderLine(line: string, lang: string, diffSpan: MatchRange | null, matchSpans: MatchRange[]) {
  const boundaries = new Set<number>([0, line.length]);
  const spans = tokenize(line, lang);
  for (const s of spans) { boundaries.add(s.start); boundaries.add(s.end); }
  if (diffSpan) { boundaries.add(diffSpan.start); boundaries.add(diffSpan.end); }
  for (const s of matchSpans) { boundaries.add(s.start); boundaries.add(s.end); }
  const pts = [...boundaries].filter((p) => p >= 0 && p <= line.length).sort((a, b) => a - b);
  const nodes: ReactNode[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (b <= a) continue;
    const text = line.slice(a, b);
    const tok = spans.find((s) => s.start <= a && s.end >= b)?.cls || '';
    const isDiff = !!diffSpan && a >= diffSpan.start && b <= diffSpan.end;
    const isMatch = matchSpans.some((s) => s.start <= a && s.end >= b);
    let cls = tok;
    if (isDiff) cls += ' fe-diff-changed';
    if (isMatch) cls += ' fe-match';
    nodes.push(cls ? <span key={`${a}-${b}`} className={cls.trim()}>{text}</span> : <span key={`${a}-${b}`}>{text}</span>);
  }
  return nodes;
}

/** 路径栏展示：把 /etc/nginx/nginx.conf 拆成目录段 + 文件名 */
function splitPath(p: string): string[] {
  return p.split('/').filter(Boolean);
}

export default function FileEditor({ sessionId, path, fileName, onClose, onSaved }: FileEditorProps) {
  const [original, setOriginal] = useState('');
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [confirmClose, setConfirmClose] = useState<'none' | 'unsaved'>('none');
  const [remoteAlert, setRemoteAlert] = useState<RemoteAlert | null>(null);
  const [remoteDeleted, setRemoteDeleted] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const editorId = useId();

  // 查找替换状态：默认收起，按需唤出（Ctrl+F 单行查找 / Ctrl+H 双行含替换）
  const [findMode, setFindMode] = useState<'none' | 'find' | 'replace'>('none');
  // 最大化态：铺满整个 IronSSH 窗口
  const [maximized, setMaximized] = useState(false);
  const [query, setQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [matchIndex, setMatchIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** 打开/保存/重载时的基线快照：stat 签名 + 远端原文，避免 stale 轮询误判 */
  const baselineRef = useRef<{ sig: string; text: string } | null>(null);
  /** 已提示或已忽略的远端变更签名，避免每轮重复弹横幅 */
  const ignoredSigRef = useRef<string>('');
  const lang = useMemo(() => langOf(fileName), [fileName]);
  const crlf = useMemo(() => original.includes('\r\n'), [original]);
  const normOriginal = useMemo(() => original.replace(/\r\n/g, '\n'), [original]);
  const normContent = useMemo(() => content.replace(/\r\n/g, '\n'), [content]);
  const dirty = normContent !== normOriginal;

  // 将未保存状态同步到全局清单，供窗口退出确认感知（支持多标签同时打开编辑器）
  useEffect(() => {
    setEditorDirty(editorId, dirty && !loading && !loadError ? { id: editorId, fileName, path } : null);
  }, [editorId, dirty, loading, loadError, fileName, path]);

  useEffect(() => () => setEditorDirty(editorId, null), [editorId]);

  // 打开时读取远端文本与元信息基线
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError('');
    setSaveError('');
    setRemoteAlert(null);
    setRemoteDeleted(false);
    setConfirmReload(false);
    ignoredSigRef.current = '';
    baselineRef.current = null;
    Promise.all([sftpReadText(sessionId, path), sftpFileStat(sessionId, path).catch(() => null)])
      .then(([text, stat]) => {
        if (!alive) return;
        baselineRef.current = {
          sig: stat?.exists ? statSig(stat) : '',
          text,
        };
        setOriginal(text);
        setContent(text);
        setLoading(false);
        setTimeout(() => textareaRef.current?.focus(), 30);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(errText(e));
        setLoading(false);
      });
    return () => { alive = false; };
  }, [sessionId, path]);

  // 每 4 秒用一次 stat 比对远端基线；仅在元数据变化时读回全文做内容比对，避免 touch 误报
  useEffect(() => {
    if (loading || loadError) return;
    let alive = true;
    let inFlight = false;
    const check = async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      try {
        const stat = await sftpFileStat(sessionId, path);
        if (!alive) return;
        if (!stat.exists) {
          setRemoteDeleted(true);
          if (ignoredSigRef.current !== 'deleted') {
            ignoredSigRef.current = 'deleted';
            setRemoteAlert({ kind: 'deleted' });
          }
          return;
        }
        setRemoteDeleted(false);
        const base = baselineRef.current;
        if (!base) return;
        const sig = statSig(stat);
        if (sig === base.sig || sig === ignoredSigRef.current) return;
        const remoteText = await sftpReadText(sessionId, path);
        if (!alive) return;
        if (remoteText === base.text) {
          // 仅 mtime/权限变化，文件内容未变：静默刷新基线
          baselineRef.current = { sig, text: remoteText };
          setOriginal(remoteText);
          return;
        }
        ignoredSigRef.current = sig;
        setRemoteAlert({ kind: 'modified', remoteText, stat });
      } catch {
        // 会话断开或临时网络异常：静默跳过，不打扰编辑，也不修改基线
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void check(), REMOTE_POLL_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, [sessionId, path, loading, loadError]);

  const lines = useMemo(() => normContent.split('\n'), [normContent]);
  const diff = useMemo(() => computeDiff(normOriginal, normContent), [normOriginal, normContent]);
  const matches = useMemo(
    () => findMatches(normContent, query, caseSensitive, useRegex, wholeWord),
    [normContent, query, caseSensitive, useRegex, wholeWord],
  );
  const regexError = useMemo(() => {
    if (!useRegex || !query) return false;
    try { new RegExp(query, 'g'); return false; } catch { return true; }
  }, [useRegex, query]);

  // 每行对应的查找匹配区间（按行起始偏移切片）
  const lineMatches = useMemo(() => {
    const out: MatchRange[][] = Array.from({ length: lines.length }, () => []);
    let offset = 0;
    let mi = 0;
    for (let i = 0; i < lines.length; i++) {
      const len = lines[i].length;
      const end = offset + len;
      while (mi < matches.length && matches[mi].start >= offset && matches[mi].start < end) {
        out[i].push({ start: matches[mi].start - offset, end: Math.min(matches[mi].end - offset, len) });
        mi++;
      }
      offset = end + 1; // +1 for '\n'
    }
    return out;
  }, [lines, matches]);

  const scrollToOffset = useCallback((offset: number, selectLen = 0) => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(offset, offset + selectLen);
    // 计算目标行在滚动容器中的位置
    const lineNo = ta.value.slice(0, offset).split('\n').length;
    const row = scrollRef.current?.querySelector<HTMLElement>(`.fe-line[data-line="${lineNo}"]`);
    if (row && scrollRef.current) {
      const box = scrollRef.current;
      const top = row.offsetTop;
      if (top < box.scrollTop + 40 || top > box.scrollTop + box.clientHeight - 60) {
        box.scrollTop = Math.max(0, top - box.clientHeight / 2);
      }
    }
  }, []);

  const jumpMatch = useCallback((delta: number) => {
    if (!matches.length) return;
    const next = (Math.min(matchIndex, matches.length - 1) + delta + matches.length) % matches.length;
    setMatchIndex(next);
    scrollToOffset(matches[next].start, matches[next].end - matches[next].start);
  }, [matches, matchIndex, scrollToOffset]);

  useEffect(() => {
    setMatchIndex(0);
  }, [query, caseSensitive, useRegex, wholeWord]);

  const doSave = useCallback(async (closeAfter = false, force = false) => {
    if (saving) return;
    if (!dirty && !force) {
      if (closeAfter) onClose();
      return;
    }
    if (remoteDeleted && !force) {
      setSaveError('远端文件已被删除，无法保存');
      return;
    }
    setSaving(true);
    setSaveError('');
    try {
      const base = baselineRef.current;
      if (!force && base) {
        // 保存前强制复核：stat + 远端全文比对，即使轮询没赶上也拦住覆盖（同秒同大小修改零漏检）
        const stat = await sftpFileStat(sessionId, path);
        if (!stat.exists) {
          setRemoteDeleted(true);
          ignoredSigRef.current = 'deleted';
          setRemoteAlert({ kind: 'deleted' });
          setSaveError('远端文件已不存在，保存已取消');
          return;
        }
        const sig = statSig(stat);
        const remoteText = await sftpReadText(sessionId, path);
        if (remoteText !== base.text) {
          ignoredSigRef.current = sig;
          setRemoteAlert({ kind: 'modified', remoteText, stat });
          setSaveError('远端文件已在别处修改，请先处理上方提示后再保存');
          return;
        }
        if (sig !== base.sig) {
          baselineRef.current = { sig, text: remoteText };
          setOriginal(remoteText);
        }
      }
      const toWrite = crlf ? normContent.replace(/\n/g, '\r\n') : normContent;
      await sftpWriteText(sessionId, path, toWrite);
      // 自身写入成功后刷新基线，避免下一轮轮询误报为本机外部变更
      const after = await sftpFileStat(sessionId, path).catch(() => null);
      baselineRef.current = {
        sig: after?.exists ? statSig(after) : '',
        text: toWrite,
      };
      ignoredSigRef.current = '';
      setOriginal(toWrite);
      setContent(toWrite);
      setRemoteAlert(null);
      setRemoteDeleted(false);
      setConfirmReload(false);
      setConfirmClose('none');
      onSaved();
      if (closeAfter) onClose();
    } catch (e) {
      setSaveError(errText(e));
    } finally {
      setSaving(false);
    }
  }, [saving, dirty, remoteDeleted, crlf, normContent, sessionId, path, onSaved, onClose]);

  const applyRemoteText = useCallback((text: string, stat?: RemoteFileStat) => {
    baselineRef.current = {
      sig: stat?.exists ? statSig(stat) : '',
      text,
    };
    ignoredSigRef.current = '';
    setOriginal(text);
    setContent(text);
    setRemoteAlert(null);
    setRemoteDeleted(false);
    setConfirmReload(false);
    setSaveError('');
    setConfirmClose('none');
  }, []);

  const reloadRemote = useCallback(() => {
    if (!remoteAlert || remoteAlert.kind !== 'modified' || remoteAlert.remoteText === undefined) return;
    if (dirty) {
      setConfirmReload(true);
      return;
    }
    applyRemoteText(remoteAlert.remoteText, remoteAlert.stat);
  }, [remoteAlert, dirty, applyRemoteText]);

  const forceOverwrite = useCallback(() => {
    if (!remoteAlert || remoteAlert.kind !== 'modified') return;
    setRemoteAlert(null);
    setConfirmReload(false);
    void doSave(false, true);
  }, [remoteAlert, doSave]);

  const ignoreRemoteChange = useCallback(() => {
    setRemoteAlert(null);
    setConfirmReload(false);
  }, []);

  const tryClose = useCallback(() => {
    if (dirty) setConfirmClose('unsaved');
    else onClose();
  }, [dirty, onClose]);

  const replaceOne = useCallback(() => {
    if (!matches.length || regexError) return;
    const idx = Math.min(matchIndex, matches.length - 1);
    const cur = matches[idx];
    try {
      const matched = normContent.slice(cur.start, cur.end);
      const replacement = useRegex
        ? matched.replace(new RegExp(query, caseSensitive ? '' : 'i'), replaceText)
        : replaceText;
      const next = normContent.slice(0, cur.start) + replacement + normContent.slice(cur.end);
      setContent(crlf ? next.replace(/\n/g, '\r\n') : next);
    } catch { /* ignore invalid regex */ }
  }, [matches, matchIndex, regexError, useRegex, query, caseSensitive, replaceText, normContent, crlf]);

  const replaceAll = useCallback(() => {
    if (!query || regexError) return;
    try {
      const re = new RegExp(useRegex ? query : escapeRegExp(query), caseSensitive ? 'g' : 'gi');
      const next = normContent.replace(re, replaceText);
      setContent(crlf ? next.replace(/\n/g, '\r\n') : next);
    } catch { /* ignore invalid regex */ }
  }, [query, regexError, useRegex, caseSensitive, replaceText, normContent, crlf]);

  // 编辑器快捷键：捕获阶段拦截，避免与 SFTP / 全局快捷键冲突
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        setFindMode('find');
        setTimeout(() => { findRef.current?.focus(); findRef.current?.select(); }, 0);
        return;
      }
      if (mod && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        e.stopPropagation();
        setFindMode('replace');
        setTimeout(() => { replaceRef.current?.focus(); replaceRef.current?.select(); }, 0);
        return;
      }
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        void doSave(false);
        return;
      }
      if (e.altKey && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        setMaximized((v) => !v);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (confirmReload) {
          setConfirmReload(false);
        } else if (confirmClose !== 'none') {
          setConfirmClose('none');
        } else if (findMode !== 'none') {
          setFindMode('none');
        } else {
          tryClose();
        }
        return;
      }
      if (e.key === 'F3') {
        e.preventDefault();
        e.stopPropagation();
        jumpMatch(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [doSave, tryClose, jumpMatch, confirmClose, confirmReload, findMode]);

  const pathParts = splitPath(path);
  const changeCount = diff.added + diff.modified + diff.removed;

  return (
    <div
      className={`modal-mask fe-mask ${maximized ? 'fe-max' : ''}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) textareaRef.current?.focus();
      }}
    >
      <div className={`modal fe-modal ${maximized ? 'fe-max' : ''}`}>
        {/* 单行标题栏：文件名 + 淡化路径 + 未保存徽章 + 最大化/还原 + 关闭 */}
        <div className="fe-head" onDoubleClick={() => setMaximized((v) => !v)}>
          <svg className="fe-head-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3.5 2h6l3 3v9h-9z" />
            <path d="M9.5 2v3h3" />
          </svg>
          <span className="fe-filename">{fileName}</span>
          <span className="fe-path" title={path}>
            <span>/</span>
            {pathParts.slice(0, -1).map((part, i) => (
              <span key={i} className="fe-path-seg">
                <span className="fe-path-sep">›</span>
                <span>{part}</span>
              </span>
            ))}
            <span className="fe-path-sep">›</span>
          </span>
          {dirty && <span className="fe-dirty-badge"><i />未保存</span>}
          {saving && <span className="fe-saving-badge">保存中…</span>}
          <span className="fe-spacer" />
          <button
            className="fe-head-btn"
            title={maximized ? '还原 (Alt+Enter / 双击标题栏)' : '最大化 (Alt+Enter / 双击标题栏)'}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={() => setMaximized((v) => !v)}
          >
            {maximized ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><rect x="2" y="4" width="8" height="8" rx="1" /><path d="M6 2h8v8h-2" /></svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" /></svg>
            )}
          </button>
          <button className="fe-head-btn" title="关闭 (Esc)" onDoubleClick={(e) => e.stopPropagation()} onClick={tryClose}>×</button>
        </div>

        {remoteAlert && !loading && !loadError && (
          <div className={`fe-remote-alert ${remoteAlert.kind === 'deleted' ? 'fe-remote-alert-danger' : ''}`}>
            <svg className="fe-remote-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 1.8L14.5 13H1.5L8 1.8z" />
              <path d="M8 6v3.2" />
              <circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none" />
            </svg>
            <div className="fe-remote-text">
              {remoteAlert.kind === 'deleted'
                ? '远端文件已被删除，无法保存（避免误重建）。可关闭编辑器或等待文件恢复。'
                : '远端文件已在别处修改，本地改动尚未写回。为避免覆盖，请选择处理方式。'}
              {confirmReload && <div className="fe-remote-warn">重新加载将放弃本地未保存的改动，确认继续？</div>}
            </div>
            <div className="fe-remote-actions">
              {confirmReload ? (
                <>
                  <button className="fe-remote-btn fe-remote-btn-danger" onClick={() => {
                    if (remoteAlert.remoteText !== undefined) applyRemoteText(remoteAlert.remoteText, remoteAlert.stat);
                  }}>放弃本地并重载</button>
                  <button className="fe-remote-btn fe-remote-btn-ghost" onClick={() => setConfirmReload(false)}>取消</button>
                </>
              ) : remoteAlert.kind === 'modified' ? (
                <>
                  <button className="fe-remote-btn" onClick={reloadRemote}>重新加载远端</button>
                  <button className="fe-remote-btn fe-remote-btn-primary" disabled={saving} onClick={forceOverwrite}>保留本地并覆盖</button>
                  <button className="fe-remote-btn fe-remote-btn-ghost" onClick={ignoreRemoteChange}>忽略</button>
                </>
              ) : (
                <button className="fe-remote-btn fe-remote-btn-ghost" onClick={ignoreRemoteChange}>知道了</button>
              )}
            </div>
          </div>
        )}

        {loading ? (
          <div className="fe-state">正在读取远端文件…</div>
        ) : loadError ? (
          <div className="fe-state fe-state-error">
            <div>无法打开：{loadError}</div>
            <button className="btn" onClick={onClose}>关闭</button>
          </div>
        ) : (
          <>
            {/* 查找替换工具条：默认收起，Ctrl+F 单行查找 / Ctrl+H 双行含替换 */}
            {findMode !== 'none' && (
              <div className={`fe-findbar ${findMode === 'replace' ? 'with-replace' : ''}`}>
                <div className="fe-findrow">
                  <svg className="fe-find-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>
                  <input
                    ref={findRef}
                    className={`fe-input ${regexError ? 'fe-input-error' : ''}`}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); jumpMatch(e.shiftKey ? -1 : 1); }
                    }}
                    placeholder="查找"
                    title={regexError ? '正则表达式无效' : '查找 (Ctrl+F)'}
                  />
                  <span className={`fe-count ${regexError ? 'fe-count-error' : ''}`}>
                    {regexError ? '正则无效' : query ? `${matches.length ? Math.min(matchIndex, matches.length - 1) + 1 : 0} / ${matches.length}` : '0 / 0'}
                  </span>
                  <button className="fe-ico-btn" title="上一个 (Shift+Enter)" disabled={!matches.length} onClick={() => jumpMatch(-1)}>
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10l4-4 4 4" /></svg>
                  </button>
                  <button className="fe-ico-btn" title="下一个 (Enter / F3)" disabled={!matches.length} onClick={() => jumpMatch(1)}>
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 6l4 4 4-4" /></svg>
                  </button>
                  <span className="fe-sep" />
                  <button className={`fe-toggle ${caseSensitive ? 'on' : ''}`} title="区分大小写" onClick={() => setCaseSensitive((v) => !v)}>Aa</button>
                  <button className={`fe-toggle ${useRegex ? 'on' : ''}`} title="使用正则表达式" onClick={() => setUseRegex((v) => !v)}>.*</button>
                  <button className={`fe-toggle ${wholeWord ? 'on' : ''}`} title="全词匹配" onClick={() => setWholeWord((v) => !v)}>ab</button>
                  <button className={`fe-toggle ${findMode === 'replace' ? 'on' : ''}`} title="切换替换行 (Ctrl+H)" onClick={() => setFindMode(findMode === 'replace' ? 'find' : 'replace')}>替换</button>
                  <span className="fe-spacer" />
                  <button className="fe-ico-btn" title="收起 (Esc)" onClick={() => setFindMode('none')}>×</button>
                </div>
                {findMode === 'replace' && (
                  <div className="fe-findrow">
                    <svg className="fe-find-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h10M8 3v6M4 12h8" /><path d="M9.5 10.5l2 2 3.5-3.5" /></svg>
                    <input
                      ref={replaceRef}
                      className="fe-input"
                      value={replaceText}
                      onChange={(e) => setReplaceText(e.target.value)}
                      placeholder="替换为"
                      title="替换 (Ctrl+H)"
                    />
                    <button className="fe-mini-btn" disabled={!matches.length || regexError} onClick={replaceOne}>替换</button>
                    <button className="fe-mini-btn" disabled={!query || regexError} onClick={replaceAll}>全部替换</button>
                  </div>
                )}
              </div>
            )}

            {/* 代码区：单列行号槽 + 高亮层 + 透明 textarea */}
            <div className="fe-code-scroll" ref={scrollRef}>
              <div className="fe-code-inner">
                <div className="fe-gutter">
                  {lines.map((_, i) => {
                    const kind = diff.kinds[i] || 'same';
                    return (
                      <div key={i} data-line={i + 1} className={`fe-gutter-line ${kind !== 'same' ? 'changed' : ''}`}>
                        <span className="fe-ln">{i + 1}</span>
                      </div>
                    );
                  })}
                </div>
                <div className="fe-code-body">
                  <pre className="fe-highlight" aria-hidden="true">
                    {lines.map((line, i) => {
                      const kind = diff.kinds[i] || 'same';
                      const base = diff.baseForMod[i];
                      const dSpan = kind === 'mod' && base !== undefined ? changedRange(base, line) : null;
                      return (
                        <div key={i} data-line={i + 1} className={`fe-line ${kind !== 'same' ? `fe-line-${kind}` : ''}`}>
                          {line ? renderLine(line, lang, dSpan, lineMatches[i] || []) : '\u200b'}
                        </div>
                      );
                    })}
                  </pre>
                  <textarea
                    ref={textareaRef}
                    className="fe-textarea"
                    value={content}
                    spellCheck={false}
                    wrap="off"
                    onChange={(e) => setContent(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {saveError && <div className="fe-save-error">{saveError}</div>}

            {/* 合并底栏：改动统计 + 保存状态 + 放弃/保存 */}
            <div className="fe-statusbar">
              <span className={changeCount ? 'fe-status-changed' : ''}>
                {changeCount ? `+${diff.added} ~${diff.modified} -${diff.removed} 改动` : '无改动'}
              </span>
              <span className={dirty ? 'fe-status-dirty' : ''}>
                {remoteAlert ? '远端已变化 · 待处理' : dirty ? '已改动 · 需要保存' : '已与远端同步'}
              </span>
              <span className="fe-spacer" />
              <button className="btn fe-foot-btn" disabled={saving || !dirty} onClick={() => { if (!dirty) onClose(); else setConfirmClose('unsaved'); }}>
                放弃
              </button>
              <button className="btn btn-primary fe-foot-btn" disabled={saving || !dirty || remoteDeleted} onClick={() => void doSave(false)}>
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </>
        )}

        {/* 关闭二次确认 */}
        {confirmClose !== 'none' && (
          <div className="fe-confirm" onClick={(e) => e.stopPropagation()}>
            <div className="fe-confirm-box">
              <div className="fe-confirm-title">有未保存的改动</div>
              <div className="fe-confirm-desc">「{fileName}」已修改但尚未写回远端，是否保存？</div>
              <div className="fe-confirm-actions">
                <button className="btn" disabled={saving} onClick={() => setConfirmClose('none')}>取消</button>
                <button className="btn btn-danger" disabled={saving} onClick={() => { setConfirmClose('none'); onClose(); }}>放弃</button>
                <button className="btn btn-primary" disabled={saving} onClick={() => void doSave(true)}>{saving ? '保存中…' : '保存并关闭'}</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
