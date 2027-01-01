import { useEffect, useState } from 'react';
import { getSystemInfo, getSystemInfoDynamic } from '../api';
import type { SystemInfo } from '../types';

interface Props {
  sessionId: string;
  /** 是否为当前可见标签；隐藏时仅 display:none，不卸载，避免切回时重复采集 */
  visible?: boolean;
}

export function SystemInfoPane({ sessionId, visible = true }: Props) {
  const [info, setInfo] = useState<SystemInfo | null>(null);

  // 静态硬件/系统信息只在首次打开标签时采集一次
  useEffect(() => {
    let alive = true;
    getSystemInfo(sessionId)
      .then((d) => { if (alive) setInfo(d); })
      .catch(() => { if (alive) setInfo(null); });
    return () => { alive = false; };
  }, [sessionId]);

  // 动态块统一 2 秒静默刷新（与左侧系统监控同频）：只替换数值字段，不清空 info，
  // 因此切标签不闪烁；仅在可见时轮询，隐藏标签不占用 SSH 命令。
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let busy = false;
    const pull = async () => {
      if (busy) return;
      busy = true;
      try {
        const d = await getSystemInfoDynamic(sessionId);
        if (alive) setInfo((prev) => (prev ? { ...prev, ...d } : prev));
      } catch {
        // 瞬时失败保留上次数值，等下一个节拍再试
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(pull, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [sessionId, visible]);

  const hiddenStyle = visible ? undefined : { display: 'none' as const };

  if (!info) return <div className="placeholder" style={hiddenStyle}>采集系统信息中…</div>;

  return (
    <div className="sysinfo" style={hiddenStyle}>
      <div className="sysinfo-block">
        <div className="sysinfo-title">基本信息</div>
        <div className="info-grid">
          <span className="k">操作系统</span><span className="v">{info.os}</span>
          <span className="k">内核</span><span className="v">{info.kernel}</span>
          <span className="k">内核版本</span><span className="v">{info.kernelVersion}</span>
          <span className="k">硬件架构</span><span className="v">{info.arch}</span>
          <span className="k">主机名称</span><span className="v">{info.hostname}</span>
        </div>
      </div>

      <div className="sysinfo-block">
        <div className="sysinfo-title">CPU</div>
        <div className="info-grid">
          <span className="k">CPU 型号</span><span className="v">{info.cpuModel}</span>
          <span className="k">核心 / 线程</span><span className="v">{info.cpuCores}</span>
          <span className="k">频率</span><span className="v">{info.cpuFreq}</span>
          <span className="k">缓存</span><span className="v">{info.cpuCache}</span>
          <span className="k">BogoMips</span><span className="v">{info.bogoMips}</span>
        </div>
        <table className="data-table" style={{ marginTop: 8, width: 560 }}>
          <colgroup>{Array.from({ length: 8 }, (_, i) => <col key={i} style={{ width: 70 }} />)}</colgroup>
          <thead>
            <tr>
              <th>用户</th><th>系统</th><th>Nice</th><th>空闲</th>
              <th>IO</th><th>硬中断</th><th>软中断</th><th>实时</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>{info.cpuTimes1.user}</td><td>{info.cpuTimes1.system}</td>
              <td>{info.cpuTimes1.nice}</td><td>{info.cpuTimes1.idle}</td>
              <td>{info.cpuTimes2.io}</td><td>{info.cpuTimes2.irq}</td>
              <td>{info.cpuTimes2.softirq}</td><td>{info.cpuTimes2.realtime}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="sysinfo-block">
        <div className="sysinfo-title">内存与交换</div>
        <table className="data-table" style={{ width: 520 }}>
          <colgroup><col style={{ width: 90 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} /></colgroup>
          <thead>
            <tr><th>类型</th><th>总量</th><th>已用</th><th>使用率</th><th>剩余</th></tr>
          </thead>
          <tbody>
            {info.memory.map((m) => (
              <tr key={m.type}>
                <td>{m.type}</td><td>{m.total}</td><td>{m.used}</td><td>{m.percent}</td><td>{m.free}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="sysinfo-block">
        <div className="sysinfo-title">网络接口</div>
        <table className="data-table" style={{ width: 760 }}>
          <colgroup>
            <col style={{ width: 110 }} /><col style={{ width: 120 }} /><col style={{ width: 120 }} />
            <col style={{ width: 120 }} /><col style={{ width: 120 }} /><col style={{ width: 100 }} />
          </colgroup>
          <thead>
            <tr><th>名称</th><th>发送累计</th><th>发送速率</th><th>接收累计</th><th>接收速率</th><th>错误</th></tr>
          </thead>
          <tbody>
            {info.nics.map((n) => (
              <tr key={n.name}>
                <td>{n.name}</td><td>{n.txTotal}</td><td>{n.txRate}</td><td>{n.rxTotal}</td><td>{n.rxRate}</td><td>{n.errors}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="sysinfo-block">
        <div className="sysinfo-title">文件系统</div>
        <table className="data-table" style={{ width: 820 }}>
          <colgroup>
            <col style={{ width: 160 }} /><col style={{ width: 100 }} /><col style={{ width: 100 }} />
            <col style={{ width: 90 }} /><col style={{ width: 100 }} /><col style={{ width: 250 }} />
          </colgroup>
          <thead>
            <tr><th>名称</th><th>大小</th><th>已用</th><th>使用率</th><th>可用</th><th>挂载点</th></tr>
          </thead>
          <tbody>
            {info.filesystems.map((f) => (
              <tr key={`${f.name}-${f.mount}`}>
                <td>{f.name}</td><td>{f.size}</td><td>{f.used}</td><td>{f.percent}</td><td>{f.avail}</td><td className="mount-cell" title={f.mount}>{f.mount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
