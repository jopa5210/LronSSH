//! 系统监控数据模型与远端 /proc、df、netdev 输出的解析逻辑

use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricBar {
    pub percent: u32,
    pub used_label: String,
    pub total_label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRow {
    pub pid: u32,
    pub rss: String,
    pub pcpu: String,
    pub comm: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMetrics {
    pub uptime: String,
    pub load: [String; 3],
    pub cpu: MetricBar,
    pub mem: MetricBar,
    pub swap: MetricBar,
    pub disk: MetricBar,
    pub net: NetSummary,
    pub processes: Vec<ProcessRow>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetSummary {
    pub name: String,
    pub rx_rate: String,
    pub tx_rate: String,
    pub rx_total: String,
    pub tx_total: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub hostname: String,
    pub os: String,
    pub kernel: String,
    pub kernel_version: String,
    pub arch: String,
    pub cpu_model: String,
    pub cpu_cores: String,
    pub cpu_freq: String,
    pub cpu_cache: String,
    pub bogo_mips: String,
    pub cpu_times1: CpuTimes1,
    pub cpu_times2: CpuTimes2,
    pub memory: Vec<MemoryRow>,
    pub nics: Vec<NicRow>,
    pub filesystems: Vec<FsRow>,
}

/// 系统信息标签中按固定节拍刷新的动态部分（不含静态硬件/系统信息）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfoDynamic {
    pub cpu_times1: CpuTimes1,
    pub cpu_times2: CpuTimes2,
    pub memory: Vec<MemoryRow>,
    pub nics: Vec<NicRow>,
    pub filesystems: Vec<FsRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CpuTimes1 {
    pub user: String,
    pub system: String,
    pub nice: String,
    pub idle: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CpuTimes2 {
    pub io: String,
    pub irq: String,
    pub softirq: String,
    pub realtime: String,
}

/// 用命令内相隔约 1 秒的两帧 `/proc/stat` 差分计算 8 列 CPU 时间占比。
/// 只取前 8 列（user/nice/system/idle/iowait/irq/softirq/steal），
/// 因为 guest/guest_nice 已包含在 user/nice 中，重复计入会让总和超过 100%。
pub(crate) fn parse_cpu_times(first: &str, second: &str) -> (CpuTimes1, CpuTimes2) {
    let nums = |s: &str| -> Vec<f64> {
        s.split_whitespace()
            .filter_map(|x| x.parse().ok())
            .collect()
    };
    let a = nums(first);
    let b = nums(second);
    let n = a.len().min(b.len()).min(8);
    let deltas: Vec<f64> = (0..n).map(|i| (b[i] - a[i]).max(0.0)).collect();
    let total: f64 = deltas.iter().sum();
    let pct = |i: usize| -> String {
        let v = if total > 0.0 {
            deltas.get(i).copied().unwrap_or(0.0) / total * 100.0
        } else {
            0.0
        };
        format!("{v:.1}%")
    };
    (
        CpuTimes1 {
            user: pct(0),
            system: pct(2),
            nice: pct(1),
            idle: pct(3),
        },
        CpuTimes2 {
            io: pct(4),
            irq: pct(5),
            softirq: pct(6),
            realtime: pct(7),
        },
    )
}

/// 解析系统信息动态块采集命令的输出；两次采样都在同一条命令内完成，
/// 不依赖 manager 的 last_cpu / last_net，避免与左侧监控互相污染差分基准。
pub(crate) fn parse_system_info_dynamic(raw: &str) -> SystemInfoDynamic {
    let sections = split_sections(raw);
    let get = |k: &str| sections.get(k).map(String::as_str).unwrap_or("");
    let (cpu_times1, cpu_times2) = parse_cpu_times(get("STAT1"), get("STAT2"));
    let mem_kb = parse_meminfo(get("MEM"));
    let mem_total = mem_kb.get("MemTotal").copied().unwrap_or(0) * 1024;
    let mem_avail = mem_kb.get("MemAvailable").copied().unwrap_or(0) * 1024;
    let swap_total = mem_kb.get("SwapTotal").copied().unwrap_or(0) * 1024;
    let swap_free = mem_kb.get("SwapFree").copied().unwrap_or(0) * 1024;
    SystemInfoDynamic {
        cpu_times1,
        cpu_times2,
        memory: vec![
            make_mem_row(
                "MEM",
                mem_total,
                mem_total.saturating_sub(mem_avail),
                mem_avail,
            ),
            make_mem_row(
                "Swap",
                swap_total,
                swap_total.saturating_sub(swap_free),
                swap_free,
            ),
        ],
        nics: parse_all_nics(get("NET1"), get("NET2")),
        filesystems: parse_all_df(get("DF")),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryRow {
    #[serde(rename = "type")]
    pub kind: String,
    pub total: String,
    pub used: String,
    pub percent: String,
    pub free: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NicRow {
    pub name: String,
    pub tx_total: String,
    pub tx_rate: String,
    pub rx_total: String,
    pub rx_rate: String,
    pub errors: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FsRow {
    pub name: String,
    pub size: String,
    pub used: String,
    pub percent: String,
    pub avail: String,
    pub mount: String,
}

pub(crate) fn split_sections(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut key: Option<String> = None;
    let mut buf = String::new();
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("===") {
            if let Some(end) = rest.find("===") {
                if let Some(k) = key.take() {
                    map.insert(k, buf.trim().to_string());
                }
                key = Some(rest[..end].to_string());
                buf.clear();
                continue;
            }
        }
        if key.is_some() {
            buf.push_str(line);
            buf.push('\n');
        }
    }
    if let Some(k) = key {
        map.insert(k, buf.trim().to_string());
    }
    map
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct CpuInfo {
    pub model: String,
    /// 逻辑处理器（线程）数
    pub cores: String,
    /// 用于展示的「物理核 / 逻辑线程」文本
    pub cores_display: String,
    pub freq: String,
    pub cache: String,
    pub bogo_mips: String,
}

/// 解析 `/proc/cpuinfo`（兼容 x86 的 model name / cpu MHz / cache size 与
/// aarch64 的 BogoMIPS / CPU implementer / CPU part），并用 sysfs 的设备树型号、
/// cpufreq、cache 大小、CPU 拓扑补齐 ARM 平台缺失的字段。
pub(crate) fn parse_cpu_info(
    cpuinfo: &str,
    dt_model: &str,
    freq_khz: &str,
    cache_sizes: &str,
    topology: &str,
) -> CpuInfo {
    let mut out = CpuInfo::default();
    let mut hw_model = String::new();
    let mut implementer = String::new();
    let mut part = String::new();

    for line in cpuinfo.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            let v = v.trim();
            match k.trim().to_ascii_lowercase().as_str() {
                "model name" => out.model = v.to_string(),
                "cpu mhz" if !v.is_empty() => out.freq = format!("{v} MHz"),
                "cache size" => out.cache = v.to_string(),
                "bogomips" => out.bogo_mips = v.to_string(),
                "hardware" | "model" if hw_model.is_empty() => hw_model = v.to_string(),
                "cpu implementer" if implementer.is_empty() => implementer = v.to_string(),
                "cpu part" if part.is_empty() => part = v.to_string(),
                _ => {}
            }
        } else if line.chars().all(|c| c.is_ascii_digit()) {
            // grep -c '^processor' /proc/cpuinfo 的输出附在 CPUINFO 段末尾
            out.cores = line.to_string();
        }
    }

    if out.model.is_empty() {
        let dt = dt_model.trim();
        if !dt.is_empty() {
            out.model = dt.to_string();
        } else if !hw_model.is_empty() {
            out.model = hw_model;
        } else if let Some(name) = arm_cpu_name(&implementer, &part) {
            out.model = name;
        }
    }
    if out.freq.is_empty() {
        if let Some(khz) = freq_khz.lines().find_map(|l| l.trim().parse::<f64>().ok()) {
            out.freq = format_freq_mhz(khz / 1000.0);
        }
    }
    if out.cache.is_empty() {
        out.cache = format_caches(cache_sizes);
    }
    out.cores_display = format_core_topology(out.cores.parse::<usize>().unwrap_or(0), topology);
    out
}

/// 按 `thread_siblings_list` 去重统计物理核心数；同一物理核的所有逻辑 CPU
/// 共享同一份兄弟掩码（如 `0,6`），因此去重后的行数就是物理核心数。
/// sysfs 不可用时退化为「逻辑数 / 逻辑数」，不会出现空值。
fn format_core_topology(logical: usize, topology: &str) -> String {
    if logical == 0 {
        return String::new();
    }
    let mut seen: Vec<&str> = Vec::new();
    for line in topology.lines() {
        let s = line.trim();
        if !s.is_empty() && !seen.contains(&s) {
            seen.push(s);
        }
    }
    let physical = if seen.is_empty() {
        logical
    } else {
        seen.len().min(logical)
    };
    format!("{physical} 核 / {logical} 线程")
}

fn arm_cpu_name(implementer: &str, part: &str) -> Option<String> {
    if !implementer.trim().eq_ignore_ascii_case("0x41") {
        return None;
    }
    let name = match part.trim().to_ascii_lowercase().as_str() {
        "0xd03" => "Cortex-A53",
        "0xd04" => "Cortex-A35",
        "0xd05" => "Cortex-A55",
        "0xd06" => "Cortex-A65",
        "0xd07" => "Cortex-A57",
        "0xd08" => "Cortex-A72",
        "0xd09" => "Cortex-A73",
        "0xd0a" => "Cortex-A75",
        "0xd0b" => "Cortex-A76",
        "0xd0c" => "Neoverse-N1",
        "0xd0d" => "Cortex-A77",
        "0xd41" => "Cortex-A78",
        "0xd44" => "Cortex-X1",
        _ => return None,
    };
    Some(format!("ARM {name}"))
}

fn format_freq_mhz(mhz: f64) -> String {
    if !mhz.is_finite() || mhz <= 0.0 {
        return String::new();
    }
    let rounded = (mhz * 10.0).round() / 10.0;
    if (rounded - rounded.round()).abs() < f64::EPSILON {
        format!("{} MHz", rounded.round() as u64)
    } else {
        format!("{rounded:.1} MHz")
    }
}

fn format_caches(raw: &str) -> String {
    let mut seen: Vec<String> = Vec::new();
    for token in raw.split_whitespace() {
        let norm = if let Some(k) = token.strip_suffix('K').or_else(|| token.strip_suffix('k')) {
            if let Ok(n) = k.parse::<u64>() {
                if n >= 1024 && n % 1024 == 0 {
                    format!("{}M", n / 1024)
                } else {
                    format!("{n}K")
                }
            } else {
                token.to_string()
            }
        } else {
            token.to_string()
        };
        if !seen.contains(&norm) {
            seen.push(norm);
        }
    }
    seen.join(" / ")
}

/// 解析 `cat /etc/passwd; echo ===GROUPS===; cat /etc/group` 的输出
pub(crate) fn parse_id_maps(raw: &str) -> (HashMap<u32, String>, HashMap<u32, String>) {
    let mut users = HashMap::new();
    let mut groups = HashMap::new();
    let (passwd, group) = raw.split_once("===GROUPS===").unwrap_or((raw, ""));
    for line in passwd.lines() {
        let mut f = line.split(':');
        if let (Some(name), Some(_), Some(uid)) = (f.next(), f.next(), f.next()) {
            if let Ok(uid) = uid.parse::<u32>() {
                users.entry(uid).or_insert_with(|| name.to_string());
            }
        }
    }
    for line in group.lines() {
        let mut f = line.split(':');
        if let (Some(name), Some(_), Some(gid)) = (f.next(), f.next(), f.next()) {
            if let Ok(gid) = gid.parse::<u32>() {
                groups.entry(gid).or_insert_with(|| name.to_string());
            }
        }
    }
    (users, groups)
}

pub(crate) fn parse_uptime(s: &str) -> String {
    let secs: f64 = s
        .split_whitespace()
        .next()
        .and_then(|x| x.parse().ok())
        .unwrap_or(0.0);
    let days = (secs / 86400.0).floor() as u64;
    let hours = ((secs % 86400.0) / 3600.0).floor() as u64;
    format!("{days}天 {hours}小时")
}

pub(crate) fn parse_load(s: &str) -> [String; 3] {
    let parts: Vec<&str> = s.split_whitespace().collect();
    [
        parts.first().copied().unwrap_or("0.00").to_string(),
        parts.get(1).copied().unwrap_or("0.00").to_string(),
        parts.get(2).copied().unwrap_or("0.00").to_string(),
    ]
}

pub(crate) fn parse_meminfo(s: &str) -> HashMap<String, u64> {
    let mut m = HashMap::new();
    for line in s.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let val: u64 = v
                .split_whitespace()
                .next()
                .and_then(|x| x.parse().ok())
                .unwrap_or(0);
            m.insert(k.trim().to_string(), val);
        }
    }
    m
}

pub(crate) fn make_bar(used: u64, total: u64) -> MetricBar {
    let percent = if total > 0 {
        ((used as f64 / total as f64) * 100.0).round() as u32
    } else {
        0
    };
    MetricBar {
        percent: percent.min(100),
        used_label: human_size(used),
        total_label: human_size(total),
    }
}

pub(crate) fn make_mem_row(kind: &str, total: u64, used: u64, free: u64) -> MemoryRow {
    let percent = if total > 0 {
        format!("{}%", ((used as f64 / total as f64) * 100.0).round() as u32)
    } else {
        "0%".into()
    };
    MemoryRow {
        kind: kind.into(),
        total: human_size(total),
        used: human_size(used),
        percent,
        free: human_size(free),
    }
}

pub(crate) fn human_size(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "K", "M", "G"];
    let mut v = bytes as f64;
    let mut i = 0;
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 || v >= 100.0 {
        format!("{v:.0}{}", UNITS[i])
    } else {
        format!("{v:.1}{}", UNITS[i])
    }
}

pub(crate) fn parse_df_root(s: &str) -> MetricBar {
    let line = s.lines().nth(1).unwrap_or("");
    let p: Vec<&str> = line.split_whitespace().collect();
    let size = p.get(1).and_then(|x| x.parse::<u64>().ok()).unwrap_or(0);
    let used = p.get(2).and_then(|x| x.parse::<u64>().ok()).unwrap_or(0);
    make_bar(used, size)
}

pub(crate) fn parse_all_df(s: &str) -> Vec<FsRow> {
    s.lines()
        .skip(1)
        .filter_map(|line| {
            let p: Vec<&str> = line.split_whitespace().collect();
            if p.len() < 6 {
                return None;
            }
            let size = p.get(1)?.parse::<u64>().ok()?;
            let used = p.get(2)?.parse::<u64>().ok()?;
            let avail = p.get(3)?.parse::<u64>().ok()?;
            let percent = p.get(4)?.to_string();
            Some(FsRow {
                name: p[0].to_string(),
                size: human_size(size),
                used: human_size(used),
                percent,
                avail: human_size(avail),
                mount: p[5].to_string(),
            })
        })
        .collect()
}

pub(crate) fn netdev_for(s: &str, nic: &str) -> Option<(u64, u64, u64)> {
    for line in s.lines() {
        if let Some((name, rest)) = line.split_once(':') {
            if name.trim() == nic {
                let p: Vec<&str> = rest.split_whitespace().collect();
                let rx = p.first().and_then(|x| x.parse().ok()).unwrap_or(0);
                let errs = p.get(2).and_then(|x| x.parse().ok()).unwrap_or(0);
                let tx = p.get(8).and_then(|x| x.parse().ok()).unwrap_or(0);
                return Some((rx, tx, errs));
            }
        }
    }
    None
}

/// 解析 /proc/net/dev 的两次采样（相隔约 1 秒），按差分计算各网卡真实收发速率。
/// 单次采样只给累计字节数，速率需两次采样相减；间隔按 1 秒估算。
pub(crate) fn parse_all_nics(first: &str, second: &str) -> Vec<NicRow> {
    let sample = |s: &str| -> Vec<(String, u64, u64, u64)> {
        s.lines()
            .filter(|l| l.contains(':'))
            .filter_map(|line| {
                let (name, rest) = line.split_once(':')?;
                let name = name.trim().to_string();
                if name.is_empty() {
                    return None;
                }
                let p: Vec<&str> = rest.split_whitespace().collect();
                let rx = p.first().and_then(|x| x.parse().ok()).unwrap_or(0u64);
                let errs = p.get(2).and_then(|x| x.parse().ok()).unwrap_or(0u64);
                let tx = p.get(8).and_then(|x| x.parse().ok()).unwrap_or(0u64);
                Some((name, rx, tx, errs))
            })
            .collect()
    };
    let later: HashMap<String, (u64, u64)> = sample(second)
        .into_iter()
        .map(|(n, rx, tx, _)| (n, (rx, tx)))
        .collect();
    sample(first)
        .into_iter()
        .map(|(name, rx, tx, errs)| {
            let (rx_rate, tx_rate) = match later.get(&name) {
                Some(&(rx2, tx2)) => (
                    format!("{}/s", human_size(rx2.saturating_sub(rx))),
                    format!("{}/s", human_size(tx2.saturating_sub(tx))),
                ),
                None => ("0 B/s".into(), "0 B/s".into()),
            };
            NicRow {
                name,
                tx_total: human_size(tx),
                tx_rate,
                rx_total: human_size(rx),
                rx_rate,
                errors: errs.to_string(),
            }
        })
        .collect()
}

/// 解析两帧 `/proc/<pid>/stat`（相隔约 1 秒），用 utime+stime 差分计算瞬时 CPU%。
/// ps 的 %CPU 是「进程自启动以来的平均值」，长期运行进程几乎不变，与 top / FinalShell 的瞬时值不符；
/// 且 ps 列对齐产生的前导/多重空格用 splitn(3, is_whitespace) 切分会丢行。/proc 双帧差分无此问题。
/// 返回按瞬时 CPU 降序的全部进程，前端再按 cpu / mem 排序取 Top5。
pub(crate) fn parse_proc_cpu(
    first: &str,
    second: &str,
    hz: u64,
    page_size: u64,
) -> Vec<ProcessRow> {
    fn snapshot(s: &str) -> HashMap<String, (u64, u64, String)> {
        let mut map = HashMap::new();
        for line in s.lines() {
            let lp = match line.find('(') {
                Some(i) => i,
                None => continue,
            };
            let rp = match line.rfind(')') {
                Some(i) if i > lp => i,
                _ => continue,
            };
            let pid = line[..lp].trim();
            let comm = line[lp + 1..rp].to_string();
            let rest: Vec<&str> = line[rp + 1..].split_whitespace().collect();
            // rest[0] 是 state（/proc 字段 3），故字段 N 对应 rest[N-3]
            let utime = rest
                .get(11)
                .and_then(|x| x.parse::<u64>().ok())
                .unwrap_or(0); // 字段 14
            let stime = rest
                .get(12)
                .and_then(|x| x.parse::<u64>().ok())
                .unwrap_or(0); // 字段 15
            let rss_pages = rest
                .get(21)
                .and_then(|x| x.parse::<u64>().ok())
                .unwrap_or(0); // 字段 24
            map.insert(pid.to_string(), (utime + stime, rss_pages, comm));
        }
        map
    }
    let prev = snapshot(first);
    let cur = snapshot(second);
    let mut rows: Vec<(f64, u64, String, u32)> = Vec::new(); // (cpu%, rss 字节, comm, pid)
    for (pid, (ticks, rss_pages, comm)) in cur {
        let base = prev.get(&pid).map(|x| x.0).unwrap_or(ticks);
        let delta = ticks.saturating_sub(base);
        let cpu_pct = delta as f64 * 100.0 / hz as f64; // 采样窗口约 1 秒
        let rss_bytes = rss_pages.saturating_mul(page_size);
        let pid_num = pid.parse::<u32>().unwrap_or(0);
        rows.push((cpu_pct, rss_bytes, comm, pid_num));
    }
    rows.sort_by(|a, b| b.0.total_cmp(&a.0));
    rows.into_iter()
        .map(|(cpu, rss, comm, pid)| ProcessRow {
            pid,
            rss: human_size(rss),
            pcpu: format!("{cpu:.1}"),
            comm,
        })
        .collect()
}

// ---------- 进程与网络 ----------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenEndpoint {
    pub ip: String,
    pub port: String,
    pub protocol: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessNetworkRow {
    pub pid: u32,
    pub user: String,
    pub cpu: String,
    pub mem: String,
    pub name: String,
    pub listen_ip: String,
    pub port: String,
    pub protocol: String,
    pub ip_count: u32,
    pub conn_count: u32,
    pub tx_rate: String,
    pub rx_rate: String,
    pub tx_total: String,
    pub rx_total: String,
    pub extra_listens: Vec<ListenEndpoint>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessNetworkSnapshot {
    pub rows: Vec<ProcessNetworkRow>,
    pub notice: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessConnection {
    pub protocol: String,
    pub local_addr: String,
    pub remote_addr: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessDetail {
    pub pid: u32,
    pub name: String,
    pub exe: String,
    pub cwd: String,
    pub cmd: String,
    pub env: Vec<String>,
    pub conn_count: u32,
    pub connections: Vec<ProcessConnection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SocketKey {
    protocol: String,
    local_ip: String,
    local_port: String,
    remote_ip: String,
    remote_port: String,
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedInet {
    key: SocketKey,
    state: String,
    pids: Vec<u32>,
    bytes_sent: Option<u64>,
    bytes_received: Option<u64>,
}

/// 从 `users:(("name",pid=123,fd=4),...)` 片段中收集去重的 PID
fn extract_pids(s: &str) -> Vec<u32> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(pos) = rest.find("pid=") {
        let tail = &rest[pos + 4..];
        let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(pid) = digits.parse::<u32>() {
            if !out.contains(&pid) {
                out.push(pid);
            }
        }
        rest = tail;
    }
    out
}

/// 拆分 `ss` 的本地/对端地址，兼容 IPv4、IPv6（`[::]:80`、`:::80`）与通配 `*`
fn split_addr_port(s: &str) -> Option<(String, String)> {
    let (ip, port) = s.rsplit_once(':')?;
    let ip = ip.trim_start_matches('[').trim_end_matches(']');
    if ip.is_empty() || port.is_empty() {
        return None;
    }
    Some((ip.to_string(), port.to_string()))
}

fn parse_counter(block: &str, name: &str) -> Option<u64> {
    for token in block.split_whitespace() {
        if let Some(v) = token.strip_prefix(name) {
            return v.trim_end_matches(',').parse::<u64>().ok();
        }
    }
    None
}

fn is_ss_state(token: &str) -> bool {
    matches!(
        token,
        "ESTAB"
            | "SYN-SENT"
            | "SYN-RECV"
            | "FIN-WAIT-1"
            | "FIN-WAIT-2"
            | "TIME-WAIT"
            | "CLOSE"
            | "CLOSE-WAIT"
            | "LAST-ACK"
            | "LISTEN"
            | "UNCONN"
            | "UNKNOWN"
    )
}

/// 解析 `ss -tulpn` 的 LISTEN / UDP UNCONN 行，按 users:(...,pid=N,...) 归属 PID
pub(crate) fn parse_ss_listen(raw: &str) -> Vec<(u32, ListenEndpoint)> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let p: Vec<&str> = line.split_whitespace().collect();
        if p.len() < 6 || !is_ss_state(p[1]) {
            continue;
        }
        let state = p[1];
        let netid = p[0];
        let protocol = netid.strip_suffix('6').unwrap_or(netid);
        if protocol != "tcp" && protocol != "udp" {
            continue;
        }
        if (protocol == "tcp" && state != "LISTEN") || (protocol == "udp" && state != "UNCONN") {
            continue;
        }
        let Some((ip, port)) = split_addr_port(p[4]) else {
            continue;
        };
        if p[5].rsplit_once(':').map(|(_, pr)| pr) != Some("*") {
            // UDP 已连接 socket 不是监听端点
            continue;
        }
        let tail = p[6..].join(" ");
        for pid in extract_pids(&tail) {
            let ep = ListenEndpoint {
                ip: ip.clone(),
                port: port.clone(),
                protocol: protocol.to_string(),
            };
            if !out.iter().any(|(p, e): &(u32, ListenEndpoint)| {
                *p == pid && e.ip == ep.ip && e.port == ep.port && e.protocol == ep.protocol
            }) {
                out.push((pid, ep));
            }
        }
    }
    out
}

/// 解析 `ss -tinp` / `ss -tnp` / `ss -u -a -n -p`（单协议输出无 Netid 列；
/// `-i` 会为每个 socket 追加多行扩展块）。若输出含 bytes_sent / bytes_received，
/// 则一并返回用于两帧差分。
pub(crate) fn parse_ss_inet(raw: &str, protocol: &str) -> Vec<ParsedInet> {
    // `ss -tnp state established` 过滤掉其它状态后会省略 State 列，表头首列为 Recv-Q；
    // 统一补上 ESTAB 前缀后复用同一套解析逻辑。
    let normalized =
        if raw.lines().next().and_then(|l| l.split_whitespace().next()) == Some("Recv-Q") {
            raw.lines()
                .filter(|l| !l.trim_start().starts_with("Recv-Q"))
                .map(|l| format!("ESTAB {l}"))
                .collect::<Vec<_>>()
                .join("\n")
        } else {
            raw.to_string()
        };
    let mut blocks: Vec<String> = Vec::new();
    for line in normalized.lines() {
        let first = line.split_whitespace().next().unwrap_or("");
        if is_ss_state(first) {
            blocks.push(line.to_string());
        } else if let Some(last) = blocks.last_mut() {
            if !first.is_empty() {
                last.push('\n');
                last.push_str(line);
            }
        }
    }
    let mut out = Vec::new();
    for block in blocks {
        let head = block.lines().next().unwrap_or("");
        let p: Vec<&str> = head.split_whitespace().collect();
        if p.len() < 5 {
            continue;
        }
        let state = p[0];
        let Some((local_ip, local_port)) = split_addr_port(p[3]) else {
            continue;
        };
        let Some((remote_ip, remote_port)) = split_addr_port(p[4]) else {
            continue;
        };
        // 仅统计已建立连接；UDP 无状态，按具体对端五元组计数
        let is_conn = if protocol == "tcp" {
            matches!(
                state,
                "ESTAB" | "SYN-RECV" | "FIN-WAIT-1" | "FIN-WAIT-2" | "LAST-ACK"
            )
        } else {
            remote_port != "*"
        };
        if !is_conn {
            continue;
        }
        out.push(ParsedInet {
            key: SocketKey {
                protocol: protocol.to_string(),
                local_ip,
                local_port,
                remote_ip,
                remote_port,
            },
            state: state.to_string(),
            pids: extract_pids(&block),
            bytes_sent: parse_counter(&block, "bytes_sent:"),
            bytes_received: parse_counter(&block, "bytes_received:"),
        });
    }
    out
}

/// 解析 `grep -H '^Uid:' /proc/[0-9]*/status` 输出：PID -> 真实 UID
pub(crate) fn parse_proc_uids(raw: &str) -> HashMap<u32, u32> {
    let mut out = HashMap::new();
    for line in raw.lines() {
        let Some(rest) = line.strip_prefix("/proc/") else {
            continue;
        };
        let Some((pid_s, tail)) = rest.split_once("/status:") else {
            continue;
        };
        let Ok(pid) = pid_s.parse::<u32>() else {
            continue;
        };
        let Some((_, uids)) = tail.split_once("Uid:") else {
            continue;
        };
        if let Some(uid) = uids
            .split_whitespace()
            .next()
            .and_then(|x| x.parse::<u32>().ok())
        {
            out.insert(pid, uid);
        }
    }
    out
}

fn is_wildcard_ip(ip: &str) -> bool {
    matches!(ip, "0.0.0.0" | "::" | "*")
}

/// 判断连接的本地端点是否命中某个监听端点（含通配地址）
fn conn_matches_listener(conn: &ParsedInet, ep: &ListenEndpoint) -> bool {
    if ep.protocol != conn.key.protocol || ep.port != conn.key.local_port {
        return false;
    }
    ep.ip == conn.key.local_ip
        || is_wildcard_ip(&ep.ip)
        || (is_wildcard_ip(&conn.key.local_ip) && !is_wildcard_ip(&ep.ip))
}

/// 把连接归属到某个监听进程：优先用 ss -p 给出的 PID；
/// 非 root 看不到其他用户 socket 的 PID 时，按本地地址 + 端口回退匹配监听端点（含通配地址）。
fn attribute_conn_pid(
    conn: &ParsedInet,
    listen_by_pid: &HashMap<u32, Vec<ListenEndpoint>>,
) -> Option<u32> {
    for pid in &conn.pids {
        if *pid > 0 {
            return Some(*pid);
        }
    }
    for (&pid, eps) in listen_by_pid {
        if eps.iter().any(|ep| conn_matches_listener(conn, ep)) {
            return Some(pid);
        }
    }
    None
}

/// 汇总两帧采样，产出「进程与网络」列表及必要的降级说明
pub(crate) fn parse_process_network(raw: &str) -> ProcessNetworkSnapshot {
    let sections = split_sections(raw);
    let get = |k: &str| sections.get(k).map(String::as_str).unwrap_or("");
    let hz = get("HZ").trim().parse::<u64>().unwrap_or(100).max(1);
    let page_size = get("PAGE").trim().parse::<u64>().unwrap_or(4096);
    let procs = parse_proc_cpu(get("PS1"), get("PS2"), hz, page_size);
    let uids = parse_proc_uids(get("UID"));
    let (passwd, _) = parse_id_maps(get("PASSWD"));

    let listen1 = parse_ss_listen(get("LISTEN1"));
    let listen_all_empty = listen1.is_empty();
    let mut listen_by_pid: HashMap<u32, Vec<ListenEndpoint>> = HashMap::new();
    for (pid, ep) in listen1 {
        let list = listen_by_pid.entry(pid).or_default();
        if !list
            .iter()
            .any(|x| x.ip == ep.ip && x.port == ep.port && x.protocol == ep.protocol)
        {
            list.push(ep);
        }
    }

    let first: HashMap<SocketKey, ParsedInet> = parse_ss_inet(get("INET1"), "tcp")
        .into_iter()
        .map(|c| (c.key.clone(), c))
        .collect();
    let second: HashMap<SocketKey, ParsedInet> = parse_ss_inet(get("INET2"), "tcp")
        .into_iter()
        .map(|c| (c.key.clone(), c))
        .collect();
    let inet_all_empty = first.is_empty() && second.is_empty();

    #[derive(Default)]
    struct Acc {
        conn_count: u32,
        tx_rate: u64,
        rx_rate: u64,
        tx_total: u64,
        rx_total: u64,
        has_bytes: bool,
        port_traffic: HashMap<String, u64>,
    }
    let mut acc: HashMap<u32, Acc> = HashMap::new();

    for (key, cur) in &second {
        let Some(pid) = attribute_conn_pid(cur, &listen_by_pid) else {
            continue;
        };
        let a = acc.entry(pid).or_default();
        a.conn_count += 1;
        let prev = first.get(key);
        let sent_diff = match (prev.and_then(|p| p.bytes_sent), cur.bytes_sent) {
            (Some(p), Some(c)) => Some(c.saturating_sub(p)),
            _ => None,
        };
        let recv_diff = match (prev.and_then(|p| p.bytes_received), cur.bytes_received) {
            (Some(p), Some(c)) => Some(c.saturating_sub(p)),
            _ => None,
        };
        let sent_total = cur.bytes_sent.unwrap_or(0);
        let recv_total = cur.bytes_received.unwrap_or(0);
        if cur.bytes_sent.is_some() || cur.bytes_received.is_some() {
            a.has_bytes = true;
        }
        a.tx_rate += sent_diff.unwrap_or(0);
        a.rx_rate += recv_diff.unwrap_or(0);
        a.tx_total += sent_total;
        a.rx_total += recv_total;
        let traffic = sent_diff.unwrap_or(0) + recv_diff.unwrap_or(0);
        *a.port_traffic
            .entry(format!(
                "{}:{}:{}",
                cur.key.protocol, cur.key.local_ip, cur.key.local_port
            ))
            .or_default() += traffic;
    }

    let rows: Vec<ProcessNetworkRow> = procs
        .into_iter()
        .map(|p| {
            let a = acc.get(&p.pid);
            let listens: Vec<ListenEndpoint> =
                listen_by_pid.get(&p.pid).cloned().unwrap_or_default();
            let user = uids
                .get(&p.pid)
                .and_then(|uid| passwd.get(uid))
                .cloned()
                .unwrap_or_else(|| "-".into());
            let (listen_ip, port, protocol, ip_count, extra_listens) = if listens.is_empty() {
                ("-".into(), "-".into(), "-".into(), 0, Vec::new())
            } else {
                let mut ips: Vec<String> = Vec::new();
                for ep in &listens {
                    if !ips.contains(&ep.ip) {
                        ips.push(ep.ip.clone());
                    }
                }
                let score = |ep: &ListenEndpoint| -> u64 {
                    a.map(|x| {
                        x.port_traffic
                            .get(&format!("{}:{}:{}", ep.protocol, ep.ip, ep.port))
                            .copied()
                            .unwrap_or(0)
                    })
                    .unwrap_or(0)
                };
                let mut ordered = listens.clone();
                ordered.sort_by(|x, y| {
                    score(y).cmp(&score(x)).then_with(|| {
                        x.port
                            .parse::<u32>()
                            .unwrap_or(u32::MAX)
                            .cmp(&y.port.parse::<u32>().unwrap_or(u32::MAX))
                    })
                });
                let primary = ordered[0].clone();
                let extra = ordered.into_iter().skip(1).collect();
                (
                    ips.join(", "),
                    primary.port,
                    primary.protocol,
                    ips.len() as u32,
                    extra,
                )
            };
            let (tx_rate, rx_rate, tx_total, rx_total) = match a {
                Some(a) if a.has_bytes => (
                    format!("{}/s", human_size(a.tx_rate)),
                    format!("{}/s", human_size(a.rx_rate)),
                    human_size(a.tx_total),
                    human_size(a.rx_total),
                ),
                _ => ("-".into(), "-".into(), "-".into(), "-".into()),
            };
            ProcessNetworkRow {
                pid: p.pid,
                user,
                cpu: format!("{}%", p.pcpu),
                mem: p.rss,
                name: p.comm,
                listen_ip,
                port,
                protocol,
                ip_count,
                conn_count: a.map(|x| x.conn_count).unwrap_or(0),
                tx_rate,
                rx_rate,
                tx_total,
                rx_total,
                extra_listens,
            }
        })
        .collect();

    let mut notices: Vec<String> = Vec::new();
    if listen_all_empty && inet_all_empty {
        notices.push("未检测到 ss 输出，监听与连接信息不可用（已降级为纯进程列表）".into());
    } else {
        if rows.iter().any(|r| r.pid == 0) {
            notices.push("当前远端用户权限有限，部分进程的 PID / 用户 / 详情不可见".into());
        }
        if !rows.iter().any(|r| r.tx_rate != "-" || r.rx_rate != "-")
            && second.values().any(|c| c.state == "ESTAB")
        {
            notices.push("远端 ss 未提供每 socket 字节统计，上传 / 下载速率不可得".into());
        }
    }
    ProcessNetworkSnapshot {
        rows,
        notice: notices.join("；"),
    }
}

/// 解析单个进程的详情采集输出；进程在采集瞬间退出时返回空名称，由调用方转成结构化错误
pub(crate) fn parse_process_detail(raw: &str, pid: u32) -> Option<ProcessDetail> {
    let sections = split_sections(raw);
    let get = |k: &str| sections.get(k).map(String::as_str).unwrap_or("");
    let name = get("NAME").trim().to_string();
    if name.is_empty() {
        return None;
    }
    let text = |k: &str| {
        let v = get(k).trim();
        if v.is_empty() {
            "-".into()
        } else {
            v.to_string()
        }
    };
    let env: Vec<String> = get("ENV")
        .lines()
        .filter(|l| l.contains('='))
        .take(200)
        .map(str::to_string)
        .collect();
    let listens: Vec<ListenEndpoint> = parse_ss_listen(get("LISTEN"))
        .into_iter()
        .filter(|(lp, _)| *lp == pid)
        .map(|(_, ep)| ep)
        .collect();
    let mut conns: Vec<ParsedInet> = parse_ss_inet(get("CONN1"), "tcp");
    conns.extend(parse_ss_inet(get("CONN2"), "udp"));
    let mut refs: HashMap<SocketKey, ParsedInet> = HashMap::new();
    for c in conns {
        refs.entry(c.key.clone()).or_insert(c);
    }
    let mut connections = Vec::new();
    for c in refs.values() {
        // 与列表同口径：优先用 ss -p 给出的 PID 归属（如 sshd / nginx worker 持有已建立连接但不监听端口）；
        // 仅在连接没有可见 PID 时（非 root 权限），按该进程的监听端点回退匹配。
        let owned_by_pid = c.pids.contains(&pid);
        let matched_by_listen =
            c.pids.is_empty() && listens.iter().any(|ep| conn_matches_listener(c, ep));
        if !owned_by_pid && !matched_by_listen {
            continue;
        }
        let item = ProcessConnection {
            protocol: c.key.protocol.clone(),
            local_addr: format!("{}:{}", c.key.local_ip, c.key.local_port),
            remote_addr: format!("{}:{}", c.key.remote_ip, c.key.remote_port),
            state: c.state.clone(),
        };
        if !connections.iter().any(|x: &ProcessConnection| {
            x.protocol == item.protocol
                && x.local_addr == item.local_addr
                && x.remote_addr == item.remote_addr
                && x.state == item.state
        }) {
            connections.push(item);
        }
    }
    Some(ProcessDetail {
        pid,
        name,
        exe: text("EXE"),
        cwd: text("CWD"),
        cmd: text("CMD"),
        env,
        conn_count: connections.len() as u32,
        connections,
    })
}

pub(crate) fn format_permissions(mode: u32) -> String {
    let mut out = String::with_capacity(10);
    out.push(if mode & 0o040000 != 0 { 'd' } else { '-' });
    for shift in [8, 5, 2] {
        let bits = (mode >> shift) & 0o7;
        out.push(if bits & 4 != 0 { 'r' } else { '-' });
        out.push(if bits & 2 != 0 { 'w' } else { '-' });
        out.push(if bits & 1 != 0 {
            if shift == 8 && mode & 0o4000 != 0 {
                's'
            } else if shift == 2 && mode & 0o1000 != 0 {
                't'
            } else {
                'x'
            }
        } else {
            if shift == 8 && mode & 0o4000 != 0 {
                'S'
            } else if shift == 2 && mode & 0o1000 != 0 {
                'T'
            } else {
                '-'
            }
        });
    }
    out
}

/// 把 SFTP 的 Unix 时间戳（秒）格式化为本地时间 "YYYY-MM-DD HH:MM"。
/// 与前端演示数据格式一致，Date.parse 可直接解析用于排序。
pub(crate) fn format_unix_secs(secs: u64) -> String {
    use chrono::{Local, TimeZone};
    match Local.timestamp_opt(secs as i64, 0).single() {
        Some(dt) => dt.format("%Y-%m-%d %H:%M").to_string(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_secs_formats_as_calendar_datetime() {
        // 1700000000 = 2023-11-14 22:13:20 UTC；本地时间依时区偏移，但格式必须为 YYYY-MM-DD HH:MM
        let s = format_unix_secs(1_700_000_000);
        assert_eq!(s.len(), 16, "应为 YYYY-MM-DD HH:MM 共 16 字符，实际: {s}");
        let b = s.as_bytes();
        assert_eq!(b[4], b'-');
        assert_eq!(b[7], b'-');
        assert_eq!(b[10], b' ');
        assert_eq!(b[13], b':');
        let year: u32 = s[0..4].parse().unwrap();
        let month: u32 = s[5..7].parse().unwrap();
        let day: u32 = s[8..10].parse().unwrap();
        let hour: u32 = s[11..13].parse().unwrap();
        let min: u32 = s[14..16].parse().unwrap();
        assert!((1970..=9999).contains(&year));
        assert!((1..=12).contains(&month), "月份越界: {s}");
        assert!((1..=31).contains(&day), "日期越界: {s}");
        assert!(hour < 24, "小时越界: {s}");
        assert!(min < 60, "分钟越界: {s}");
        // 关键回归：不能出现把天数当年份的 20812-12-50 之类异常值
        assert!(year < 3000, "年份异常（疑似把纪元天数当年份）: {s}");
        assert_eq!(format_unix_secs(0).len(), 16);
    }

    #[test]
    fn parse_id_maps_resolves_uid_gid_to_names() {
        let raw = concat!(
            "root:x:0:0:root:/root:/bin/bash\n",
            "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\n",
            "mysql:x:119:125:MySQL Server:/var/lib/mysql:/bin/false\n",
            "===GROUPS===\n",
            "root:x:0:\n",
            "daemon:x:1:\n",
            "mysql:x:125:\n",
        );
        let (users, groups) = parse_id_maps(raw);
        assert_eq!(users.get(&0).map(String::as_str), Some("root"));
        assert_eq!(users.get(&119).map(String::as_str), Some("mysql"));
        assert_eq!(groups.get(&0).map(String::as_str), Some("root"));
        assert_eq!(groups.get(&125).map(String::as_str), Some("mysql"));
        assert!(!users.contains_key(&999));
    }

    #[test]
    fn parse_proc_cpu_computes_instant_cpu_and_keeps_space_in_comm() {
        // 构造两帧 /proc/<pid>/stat：utime(字段14)、stime(字段15)、rss(字段24，页)
        // 字段 3 起：state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime ... rss
        fn stat_line(pid: &str, comm: &str, utime: u64, stime: u64, rss_pages: u64) -> String {
            let mut fields: Vec<String> = vec![
                "S".into(),
                "1".into(),
                "1".into(),
                "1".into(),
                "0".into(),
                "0".into(),
                "0".into(),
                "0".into(),
                "0".into(),
                "0".into(),
                "0".into(),
            ];
            fields.push(utime.to_string()); // 字段 14
            fields.push(stime.to_string()); // 字段 15
            for _ in 0..8 {
                fields.push("0".into());
            } // 字段 16..23
            fields.push(rss_pages.to_string()); // 字段 24
            format!("{pid} ({comm}) {}", fields.join(" "))
        }
        let first = format!(
            "{}\n{}\n",
            stat_line("100", "uvicorn", 1000, 200, 50000),
            stat_line("200", "my worker (v2)", 500, 100, 2000),
        );
        let second = format!(
            "{}\n{}\n",
            stat_line("100", "uvicorn", 1029, 200, 50000), // delta=29 ticks -> 29.0% @ HZ=100
            stat_line("200", "my worker (v2)", 505, 100, 2000), // delta=5 -> 5.0%
        );
        let rows = parse_proc_cpu(&first, &second, 100, 4096);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].comm, "uvicorn");
        assert_eq!(rows[0].pcpu, "29.0");
        assert_eq!(rows[0].rss, "195M"); // 50000 * 4096 = 204800000 B ≈ 195.3M
        assert_eq!(rows[1].comm, "my worker (v2)");
        assert_eq!(rows[1].pcpu, "5.0");
    }

    #[test]
    fn parse_cpu_info_handles_x86_and_arm_proc_cpuinfo() {
        let x86 = concat!(
            "processor\t: 0\n",
            "model name\t: Intel(R) Core(TM) i7-8700K\n",
            "cpu MHz\t\t: 3700.000\n",
            "cache size\t: 12288 KB\n",
            "bogomips\t: 7400.00\n",
            "4\n",
        );
        let info = parse_cpu_info(x86, "", "", "", "");
        assert_eq!(info.model, "Intel(R) Core(TM) i7-8700K");
        assert_eq!(info.cores, "4");
        assert_eq!(info.cores_display, "4 核 / 4 线程");
        assert_eq!(info.freq, "3700.000 MHz");
        assert_eq!(info.cache, "12288 KB");
        assert_eq!(info.bogo_mips, "7400.00");

        // 树莓派 5（aarch64）：/proc/cpuinfo 无 model name / cpu MHz / cache size，
        // 且 BogoMIPS 首字母大写；频率与缓存需由 sysfs 补齐
        let arm = concat!(
            "processor\t: 0\n",
            "BogoMIPS\t: 108.00\n",
            "Features\t: fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics\n",
            "CPU implementer\t: 0x41\n",
            "CPU architecture: 8\n",
            "CPU variant\t: 0x0\n",
            "CPU part\t: 0xd0b\n",
            "CPU revision\t: 1\n",
            "4\n",
        );
        let info = parse_cpu_info(
            arm,
            "Raspberry Pi 5 Model B Rev 1.0",
            "2400000\n",
            "64K\n64K\n1024K\n",
            "0\n1\n2\n3\n",
        );
        assert_eq!(info.model, "Raspberry Pi 5 Model B Rev 1.0");
        assert_eq!(info.cores, "4");
        assert_eq!(info.cores_display, "4 核 / 4 线程");
        assert_eq!(info.freq, "2400 MHz");
        assert_eq!(info.cache, "64K / 1M");
        assert_eq!(info.bogo_mips, "108.00");

        // 无设备树型号时按 ARM implementer + part 回退到 Cortex-A76
        let fallback = parse_cpu_info(arm, "", "1800000\n", "", "");
        assert_eq!(fallback.model, "ARM Cortex-A76");
        assert_eq!(fallback.freq, "1800 MHz");
    }

    #[test]
    fn format_core_topology_counts_physical_cores_via_sibling_masks() {
        // 6 核 12 线程：每对超线程逻辑 CPU 共享同一份 thread_siblings_list
        let smt = "0,6\n1,7\n2,8\n3,9\n4,10\n5,11\n0,6\n1,7\n2,8\n3,9\n4,10\n5,11\n";
        assert_eq!(format_core_topology(12, smt), "6 核 / 12 线程");
        // sysfs 不可用时退化为逻辑数 / 逻辑数
        assert_eq!(format_core_topology(4, ""), "4 核 / 4 线程");
        assert_eq!(format_core_topology(0, smt), "");
    }

    #[test]
    fn parse_cpu_times_splits_eight_columns_without_guest_double_count() {
        let first = "cpu 100 10 50 800 5 2 3 0 10 5";
        let second = "cpu 200 20 100 900 15 4 6 5 30 15";
        let (t1, t2) = parse_cpu_times(first, second);
        assert_eq!(t1.user, "35.7%");
        assert_eq!(t1.system, "17.9%");
        assert_eq!(t1.nice, "3.6%");
        assert_eq!(t1.idle, "35.7%");
        assert_eq!(t2.io, "3.6%");
        assert_eq!(t2.irq, "0.7%");
        assert_eq!(t2.softirq, "1.1%");
        assert_eq!(t2.realtime, "1.8%");
        let sum: f64 = [
            &t1.user,
            &t1.system,
            &t1.nice,
            &t1.idle,
            &t2.io,
            &t2.irq,
            &t2.softirq,
            &t2.realtime,
        ]
        .iter()
        .map(|s| s.trim_end_matches('%').parse::<f64>().unwrap())
        .sum();
        assert!(
            (sum - 100.0).abs() < 1.0,
            "八列占比之和应接近 100%，实际 {sum}"
        );

        // 两帧相同 / 缺字段时不应 panic，全部归零
        let (zero1, zero2) = parse_cpu_times("cpu 1 2 3", "cpu 1 2 3");
        assert_eq!(zero1.user, "0.0%");
        assert_eq!(zero2.realtime, "0.0%");
    }

    #[test]
    fn parse_system_info_dynamic_reads_self_contained_sections() {
        let raw = concat!(
            "===STAT1===\n",
            "cpu 100 0 50 850 0 0 0 0 0 0\n",
            "===MEM===\n",
            "MemTotal:       1024 kB\n",
            "MemAvailable:    512 kB\n",
            "SwapTotal:       256 kB\n",
            "SwapFree:        256 kB\n",
            "===NET1===\n",
            "eth0: 1000 0 0 0 0 0 0 0 2000 0 0 0 0\n",
            "===DF===\n",
            "===STAT2===\n",
            "cpu 200 0 100 900 0 0 0 0 0 0\n",
            "===NET2===\n",
            "eth0: 3000 0 0 0 0 0 0 0 4000 0 0 0 0\n",
        );
        let d = parse_system_info_dynamic(raw);
        assert_eq!(d.cpu_times1.user, "50.0%");
        assert_eq!(d.cpu_times1.idle, "25.0%");
        assert_eq!(d.memory.len(), 2);
        assert_eq!(d.memory[0].total, "1.0M");
        assert_eq!(d.nics.len(), 1);
        assert_eq!(d.nics[0].name, "eth0");
        assert!(d.nics[0].rx_rate.ends_with("/s"));
        assert!(d.nics[0].tx_rate.ends_with("/s"));
    }

    fn test_stat_line(pid: &str, comm: &str, utime: u64, stime: u64, rss_pages: u64) -> String {
        let mut fields: Vec<String> = vec![
            "S".into(),
            "1".into(),
            "1".into(),
            "1".into(),
            "0".into(),
            "0".into(),
            "0".into(),
            "0".into(),
            "0".into(),
            "0".into(),
            "0".into(),
        ];
        fields.push(utime.to_string());
        fields.push(stime.to_string());
        for _ in 0..8 {
            fields.push("0".into());
        }
        fields.push(rss_pages.to_string());
        format!("{pid} ({comm}) {}", fields.join(" "))
    }

    #[test]
    fn parse_process_network_aggregates_listens_conns_and_rate() {
        let raw = format!(
            concat!(
                "===PS1===\n{}\n{}\n",
                "===PS2===\n{}\n{}\n",
                "===UID===\n/proc/100/status:Uid:\t0\t0\t0\t0\n/proc/200/status:Uid:\t1000\t1000\t1000\t1000\n",
                "===PASSWD===\nroot:x:0:0:root:/root:/bin/bash\npi:x:1000:1000:Pi:/home/pi:/bin/bash\n",
                "===LISTEN1===\n",
                "Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n",
                "tcp LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:((\"nginx\",pid=100,fd=6))\n",
                "tcp LISTEN 0 511 :::80 :::* users:((\"nginx\",pid=100,fd=7))\n",
                "tcp LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:((\"app\",pid=200,fd=3))\n",
                "===INET1===\n",
                "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n",
                "ESTAB 0 0 192.168.1.10:80 192.168.1.23:52144 users:((\"nginx\",pid=100,fd=8))\n",
                "         bytes_sent:1000 bytes_received:2000\n",
                "===INET2===\n",
                "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n",
                "ESTAB 0 0 192.168.1.10:80 192.168.1.23:52144 users:((\"nginx\",pid=100,fd=8))\n",
                "         bytes_sent:1500 bytes_received:9000\n",
                "===HZ===\n100\n===PAGE===\n4096\n",
            ),
            test_stat_line("100", "nginx", 100, 10, 10000),
            test_stat_line("200", "app", 50, 5, 5000),
            test_stat_line("100", "nginx", 130, 10, 10000),
            test_stat_line("200", "app", 52, 5, 5000),
        );
        let snap = parse_process_network(&raw);
        assert_eq!(snap.rows.len(), 2);
        assert_eq!(snap.notice, "");
        let nginx = snap.rows.iter().find(|r| r.pid == 100).unwrap();
        assert_eq!(nginx.user, "root");
        assert_eq!(nginx.cpu, "30.0%");
        assert_eq!(nginx.name, "nginx");
        assert_eq!(nginx.listen_ip, "0.0.0.0, ::");
        assert_eq!(nginx.ip_count, 2);
        assert_eq!(nginx.port, "80");
        assert_eq!(nginx.protocol, "tcp");
        assert_eq!(nginx.conn_count, 1);
        assert_eq!(nginx.tx_rate, "500B/s");
        assert_eq!(nginx.rx_rate, "6.8K/s");
        assert_eq!(nginx.tx_total, "1.5K");
        assert_eq!(nginx.rx_total, "8.8K");
        assert_eq!(nginx.extra_listens.len(), 1);
        let app = snap.rows.iter().find(|r| r.pid == 200).unwrap();
        assert_eq!(app.user, "pi");
        assert_eq!(app.listen_ip, "127.0.0.1");
        assert_eq!(app.ip_count, 1);
        assert_eq!(app.conn_count, 0);
        assert_eq!(app.tx_rate, "-");
    }

    #[test]
    fn parse_process_network_falls_back_to_listener_when_pid_hidden() {
        let raw = format!(
            concat!(
                "===PS1===\n{}\n",
                "===PS2===\n{}\n",
                "===LISTEN1===\n",
                "tcp LISTEN 0 511 0.0.0.0:8080 0.0.0.0:* users:((\"svc\",pid=300,fd=6))\n",
                "===INET1===\n",
                "ESTAB 0 0 10.0.0.5:8080 10.0.0.9:44444\n",
                "===INET2===\n",
                "ESTAB 0 0 10.0.0.5:8080 10.0.0.9:44444\n",
                "===HZ===\n100\n===PAGE===\n4096\n",
            ),
            test_stat_line("300", "svc", 10, 0, 1000),
            test_stat_line("300", "svc", 20, 0, 1000),
        );
        let snap = parse_process_network(&raw);
        assert_eq!(snap.rows.len(), 1);
        assert_eq!(snap.rows[0].pid, 300);
        assert_eq!(
            snap.rows[0].conn_count, 1,
            "非 root 看不到 socket pid 时应按监听端口归属"
        );
        assert!(
            snap.notice.contains("字节统计"),
            "无 bytes_sent 时应说明速率不可得: {}",
            snap.notice
        );
    }

    #[test]
    fn parse_process_detail_reads_fields_env_and_connections() {
        let raw = concat!(
            "===NAME===\nnginx\n",
            "===EXE===\n/usr/sbin/nginx\n",
            "===CWD===\n/\n",
            "===CMD===\nnginx: master process /usr/sbin/nginx   \n",
            "===ENV===\nPATH=/usr/bin\nHOME=/root\n",
            "===LISTEN===\n",
            "tcp LISTEN 0 511 127.0.0.1:80 0.0.0.0:* users:((\"nginx\",pid=100,fd=6))\n",
            "===CONN1===\n",
            "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n",
            "ESTAB 0 0 127.0.0.1:80 127.0.0.1:54321 users:((\"nginx\",pid=100,fd=8))\n",
            "===CONN2===\n",
        );
        let d = parse_process_detail(raw, 100).unwrap();
        assert_eq!(d.pid, 100);
        assert_eq!(d.name, "nginx");
        assert_eq!(d.exe, "/usr/sbin/nginx");
        assert_eq!(d.cwd, "/");
        assert_eq!(d.cmd, "nginx: master process /usr/sbin/nginx");
        assert_eq!(d.env, vec!["PATH=/usr/bin", "HOME=/root"]);
        assert_eq!(d.conn_count, 1);
        assert_eq!(d.connections[0].remote_addr, "127.0.0.1:54321");
        assert_eq!(d.connections[0].state, "ESTAB");
        assert!(parse_process_detail("===NAME===\n", 100).is_none());
    }

    #[test]
    fn parse_process_detail_includes_connections_owned_by_pid_without_listen() {
        // sshd 子进程持有已建立连接但没有 LISTEN 端点，应与列表同口径展示
        let raw = concat!(
            "===NAME===\nsshd\n",
            "===EXE===\n/usr/sbin/sshd\n",
            "===CWD===\n/\n",
            "===CMD===\nsshd: root@pts/2\n",
            "===ENV===\n",
            "===LISTEN===\n",
            "tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=536,fd=3))\n",
            "===CONN1===\n",
            "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n",
            "ESTAB 0 0 10.10.10.161:22 10.10.10.1:51234 users:((\"sshd\",pid=3762225,fd=3))\n",
            "===CONN2===\n",
        );
        let d = parse_process_detail(raw, 3762225).unwrap();
        assert_eq!(d.conn_count, 1);
        assert_eq!(d.connections[0].local_addr, "10.10.10.161:22");
        assert_eq!(d.connections[0].remote_addr, "10.10.10.1:51234");

        // 监听进程 536 不应把已归属子进程的连接重复算入
        let master = parse_process_detail(raw, 536).unwrap();
        assert_eq!(master.conn_count, 0);
    }

    #[test]
    fn parse_process_detail_handles_ss_without_state_column() {
        // `ss -tnp state established` 省略 State 列，表头以 Recv-Q 开头
        let raw = concat!(
            "===NAME===\nsshd\n",
            "===EXE===\n/usr/sbin/sshd\n",
            "===CWD===\n/\n",
            "===CMD===\nsshd: root@pts/2\n",
            "===ENV===\n",
            "===LISTEN===\n",
            "===CONN1===\n",
            "Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n",
            "0 124 10.10.10.181:22 10.10.10.10:63536 users:((\"sshd\",pid=3777468,fd=4))\n",
            "===CONN2===\n",
        );
        let d = parse_process_detail(raw, 3777468).unwrap();
        assert_eq!(d.conn_count, 1);
        assert_eq!(d.connections[0].local_addr, "10.10.10.181:22");
        assert_eq!(d.connections[0].remote_addr, "10.10.10.10:63536");
        assert_eq!(d.connections[0].state, "ESTAB");
    }
}
