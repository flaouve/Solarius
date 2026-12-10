use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::error::SolariusError;

const CPU_SECONDS_SCALE: f64 = 1_000_000.0;

/// Origin of a [`SystemMetrics`] snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MetricsSource {
    /// Collected directly from the local machine via `sysinfo`.
    Local,
    /// Collected from a remote Linux host via SSH `exec` (`/proc` + `df -kP /`).
    SshProc,
    /// Collected from a Prometheus `node_exporter` HTTP endpoint.
    NodeExporter,
    /// Collected from a Prometheus `windows_exporter` HTTP endpoint.
    WindowsExporter,
}

/// Live CPU, RAM, swap, and root filesystem metrics for a terminal host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SystemMetrics {
    pub available: bool,
    pub source: MetricsSource,
    pub cpu_percent: f32,
    pub cpu_cores: u32,
    pub ram_used_bytes: u64,
    pub ram_total_bytes: u64,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
    pub disk_used_bytes: u64,
    pub disk_total_bytes: u64,
    pub reason: Option<String>,
}

impl SystemMetrics {
    /// Builds an unavailable metrics response without raising an error.
    pub fn unavailable(source: MetricsSource, reason: impl Into<String>) -> Self {
        Self {
            available: false,
            source,
            cpu_percent: 0.0,
            cpu_cores: 0,
            ram_used_bytes: 0,
            ram_total_bytes: 0,
            swap_used_bytes: 0,
            swap_total_bytes: 0,
            disk_used_bytes: 0,
            disk_total_bytes: 0,
            reason: Some(reason.into()),
        }
    }
}

/// Cumulative CPU time sample used to compute usage deltas across polls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CpuSample {
    pub total: u64,
    pub idle: u64,
}

/// Computes CPU usage percentage (`0.0..=100.0`) from two cumulative CPU samples.
///
/// Returns `0.0` when `prev` is `None`, when `curr` has zero elapsed total time,
/// or when counters appear to have reset.
pub fn compute_cpu_delta_percent(prev: Option<&CpuSample>, curr: &CpuSample) -> f32 {
    let Some(prev) = prev else {
        return 0.0;
    };
    if curr.total <= prev.total || curr.idle < prev.idle {
        return 0.0;
    }
    let total_delta = curr.total - prev.total;
    if total_delta == 0 {
        return 0.0;
    }
    let idle_delta = curr.idle - prev.idle;
    let active_delta = total_delta.saturating_sub(idle_delta);
    let pct = (active_delta as f64 / total_delta as f64) * 100.0;
    if !pct.is_finite() {
        return 0.0;
    }
    (pct as f32).clamp(0.0, 100.0)
}

/// Parses concatenated Linux `/proc/stat`, `/proc/meminfo`, and `df -kP /` output.
pub fn parse_proc_snapshot(
    raw: &str,
    prev_cpu: Option<&CpuSample>,
) -> Result<(SystemMetrics, CpuSample), SolariusError> {
    let mut cpu_sample: Option<CpuSample> = None;
    let mut cpu_cores: u32 = 0;

    let mut mem_total_kb: Option<u64> = None;
    let mut mem_avail_kb: Option<u64> = None;
    let mut mem_free_kb: Option<u64> = None;
    let mut buffers_kb: Option<u64> = None;
    let mut cached_kb: Option<u64> = None;
    let mut swap_total_kb: Option<u64> = None;
    let mut swap_free_kb: Option<u64> = None;

    let mut disk_total_bytes: u64 = 0;
    let mut disk_used_bytes: u64 = 0;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("cpu") {
            if rest.starts_with(char::is_whitespace) {
                if let Some(sample) = parse_proc_stat_cpu_line(rest) {
                    cpu_sample = Some(sample);
                }
                continue;
            }
            if is_per_core_cpu_suffix(rest) {
                cpu_cores = cpu_cores.saturating_add(1);
                continue;
            }
        }

        if let Some((key, value_kb)) = parse_meminfo_line(trimmed) {
            match key {
                "MemTotal" => mem_total_kb = Some(value_kb),
                "MemAvailable" => mem_avail_kb = Some(value_kb),
                "MemFree" => mem_free_kb = Some(value_kb),
                "Buffers" => buffers_kb = Some(value_kb),
                "Cached" => cached_kb = Some(value_kb),
                "SwapTotal" => swap_total_kb = Some(value_kb),
                "SwapFree" => swap_free_kb = Some(value_kb),
                _ => {}
            }
            continue;
        }

        if let Some((total_b, used_b)) = parse_df_root_line(trimmed) {
            disk_total_bytes = total_b;
            disk_used_bytes = used_b;
        }
    }

    let cpu_sample = cpu_sample
        .ok_or_else(|| SolariusError::InvalidInput("missing /proc/stat cpu line".into()))?;
    let mem_total_kb = mem_total_kb
        .ok_or_else(|| SolariusError::InvalidInput("missing MemTotal in /proc/meminfo".into()))?;

    let ram_total_bytes = mem_total_kb.saturating_mul(1024);
    let avail_kb = mem_avail_kb.unwrap_or_else(|| {
        mem_free_kb
            .unwrap_or(0)
            .saturating_add(buffers_kb.unwrap_or(0))
            .saturating_add(cached_kb.unwrap_or(0))
    });
    let ram_avail_bytes = avail_kb.saturating_mul(1024).min(ram_total_bytes);
    let ram_used_bytes = ram_total_bytes.saturating_sub(ram_avail_bytes);

    let swap_total_bytes = swap_total_kb.unwrap_or(0).saturating_mul(1024);
    let swap_free_bytes = swap_free_kb
        .unwrap_or(0)
        .saturating_mul(1024)
        .min(swap_total_bytes);
    let swap_used_bytes = swap_total_bytes.saturating_sub(swap_free_bytes);

    let cpu_percent = compute_cpu_delta_percent(prev_cpu, &cpu_sample);

    Ok((
        SystemMetrics {
            available: true,
            source: MetricsSource::SshProc,
            cpu_percent,
            cpu_cores: cpu_cores.max(1),
            ram_used_bytes,
            ram_total_bytes,
            swap_used_bytes,
            swap_total_bytes,
            disk_used_bytes,
            disk_total_bytes,
            reason: None,
        },
        cpu_sample,
    ))
}

fn is_per_core_cpu_suffix(rest: &str) -> bool {
    let mut chars = rest.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_digit() {
        return false;
    }
    for ch in chars {
        if ch.is_ascii_digit() {
            continue;
        }
        return ch.is_ascii_whitespace();
    }
    false
}

fn parse_proc_stat_cpu_line(rest: &str) -> Option<CpuSample> {
    let mut nums = [0u64; 8];
    let mut count = 0usize;
    for tok in rest.split_whitespace() {
        let val = tok.parse::<u64>().ok()?;
        if count < nums.len() {
            nums[count] = val;
        }
        count += 1;
    }
    if count < 4 {
        return None;
    }
    // Linux /proc/stat first 8 columns are user, nice, system, idle, iowait, irq, softirq, steal.
    // Columns 9-10 (guest, guest_nice) are already included in user/nice by the kernel.
    let total = nums.iter().copied().fold(0u64, u64::saturating_add);
    let idle = nums[3].saturating_add(nums[4]);
    Some(CpuSample { total, idle })
}

fn parse_meminfo_line(line: &str) -> Option<(&str, u64)> {
    let (key, rest) = line.split_once(':')?;
    let value = rest.split_whitespace().next()?.parse::<u64>().ok()?;
    Some((key.trim(), value))
}

fn parse_df_root_line(line: &str) -> Option<(u64, u64)> {
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 6 {
        return None;
    }
    let mountpoint = parts[parts.len() - 1];
    let capacity = parts[parts.len() - 2];
    if mountpoint != "/" || !capacity.ends_with('%') {
        return None;
    }
    let total_kb = parts[parts.len() - 5].parse::<u64>().ok()?;
    let used_kb = parts[parts.len() - 4].parse::<u64>().ok()?;
    let _avail_kb = parts[parts.len() - 3].parse::<u64>().ok()?;
    Some((total_kb.saturating_mul(1024), used_kb.saturating_mul(1024)))
}

#[derive(Default)]
struct NodeExporterAcc {
    seen_cpu: bool,
    seen_mem: bool,
    cores: HashSet<String>,
    cpu_total_secs: f64,
    cpu_idle_secs: f64,
    mem_total: Option<u64>,
    mem_avail: Option<u64>,
    mem_free: Option<u64>,
    swap_total: Option<u64>,
    swap_free: Option<u64>,
    root_fs_size: Option<u64>,
    root_fs_avail: Option<u64>,
    rootfs_fallback_size: Option<u64>,
    rootfs_fallback_avail: Option<u64>,
}

#[derive(Default)]
struct WindowsExporterAcc {
    seen_cpu: bool,
    seen_mem: bool,
    cores: HashSet<String>,
    cpu_total_secs: f64,
    cpu_idle_secs: f64,
    mem_total: Option<u64>,
    mem_free: Option<u64>,
    c_size: Option<u64>,
    c_free: Option<u64>,
    volumes_size: HashMap<String, u64>,
    volumes_free: HashMap<String, u64>,
    volume_order: Vec<String>,
}

/// Parses Prometheus text exposition output from `node_exporter` or `windows_exporter`.
pub fn parse_prometheus_metrics(
    body: &str,
    prev_cpu: Option<&CpuSample>,
) -> Result<(SystemMetrics, CpuSample), SolariusError> {
    let mut node = NodeExporterAcc::default();
    let mut win = WindowsExporterAcc::default();

    for line in body.lines() {
        let Some(sample) = parse_prometheus_line(line) else {
            continue;
        };
        let name = sample.name;
        let labels = &sample.labels;
        let val = sample.value;

        match name {
            "node_cpu_seconds_total" => {
                node.seen_cpu = true;
                if let Some(cpu) = find_label(labels, "cpu") {
                    node.cores.insert(cpu.to_string());
                }
                node.cpu_total_secs += val;
                if find_label(labels, "mode") == Some("idle") {
                    node.cpu_idle_secs += val;
                }
            }
            "node_memory_MemTotal_bytes" => {
                node.seen_mem = true;
                node.mem_total = Some(f64_to_u64_bytes(val));
            }
            "node_memory_MemAvailable_bytes" => {
                node.seen_mem = true;
                node.mem_avail = Some(f64_to_u64_bytes(val));
            }
            "node_memory_MemFree_bytes" => {
                node.seen_mem = true;
                node.mem_free = Some(f64_to_u64_bytes(val));
            }
            "node_memory_SwapTotal_bytes" => {
                node.swap_total = Some(f64_to_u64_bytes(val));
            }
            "node_memory_SwapFree_bytes" => {
                node.swap_free = Some(f64_to_u64_bytes(val));
            }
            "node_filesystem_size_bytes" if find_label(labels, "mountpoint") == Some("/") => {
                let bytes = f64_to_u64_bytes(val);
                if find_label(labels, "fstype") == Some("rootfs") {
                    node.rootfs_fallback_size = Some(bytes);
                } else {
                    node.root_fs_size = Some(bytes);
                }
            }
            "node_filesystem_avail_bytes" if find_label(labels, "mountpoint") == Some("/") => {
                let bytes = f64_to_u64_bytes(val);
                if find_label(labels, "fstype") == Some("rootfs") {
                    node.rootfs_fallback_avail = Some(bytes);
                } else {
                    node.root_fs_avail = Some(bytes);
                }
            }
            "windows_cpu_time_total" => {
                win.seen_cpu = true;
                if let Some(core) = find_label(labels, "core").or_else(|| find_label(labels, "cpu"))
                {
                    win.cores.insert(core.to_string());
                }
                win.cpu_total_secs += val;
                if find_label(labels, "mode") == Some("idle") {
                    win.cpu_idle_secs += val;
                }
            }
            "windows_os_visible_memory_bytes" => {
                win.seen_mem = true;
                win.mem_total = Some(f64_to_u64_bytes(val));
            }
            "windows_os_physical_memory_free_bytes" => {
                win.seen_mem = true;
                win.mem_free = Some(f64_to_u64_bytes(val));
            }
            "windows_logical_disk_size_bytes" => {
                let bytes = f64_to_u64_bytes(val);
                record_windows_disk(
                    find_label(labels, "volume"),
                    bytes,
                    &mut win.c_size,
                    &mut win.volumes_size,
                    Some(&mut win.volume_order),
                );
            }
            "windows_logical_disk_free_bytes" => {
                let bytes = f64_to_u64_bytes(val);
                record_windows_disk(
                    find_label(labels, "volume"),
                    bytes,
                    &mut win.c_free,
                    &mut win.volumes_free,
                    None,
                );
            }
            _ => {}
        }
    }

    if node.seen_cpu || node.seen_mem {
        return Ok(finalize_node_exporter(node, prev_cpu));
    }
    if win.seen_cpu || win.seen_mem {
        return Ok(finalize_windows_exporter(win, prev_cpu));
    }

    Err(SolariusError::InvalidInput(
        "no supported node_exporter or windows_exporter metrics found".into(),
    ))
}

fn finalize_node_exporter(
    node: NodeExporterAcc,
    prev_cpu: Option<&CpuSample>,
) -> (SystemMetrics, CpuSample) {
    let cpu_sample = seconds_to_cpu_sample(node.cpu_total_secs, node.cpu_idle_secs);
    let cpu_percent = compute_cpu_delta_percent(prev_cpu, &cpu_sample);
    let cpu_cores = u32::try_from(node.cores.len()).unwrap_or(u32::MAX).max(1);

    let ram_total_bytes = node.mem_total.unwrap_or(0);
    let ram_avail_bytes = node
        .mem_avail
        .or(node.mem_free)
        .unwrap_or(0)
        .min(ram_total_bytes);
    let ram_used_bytes = ram_total_bytes.saturating_sub(ram_avail_bytes);

    let swap_total_bytes = node.swap_total.unwrap_or(0);
    let swap_free_bytes = node.swap_free.unwrap_or(0).min(swap_total_bytes);
    let swap_used_bytes = swap_total_bytes.saturating_sub(swap_free_bytes);

    let disk_total_bytes = node.root_fs_size.or(node.rootfs_fallback_size).unwrap_or(0);
    let disk_avail_bytes = node
        .root_fs_avail
        .or(node.rootfs_fallback_avail)
        .unwrap_or(0)
        .min(disk_total_bytes);
    let disk_used_bytes = disk_total_bytes.saturating_sub(disk_avail_bytes);

    (
        SystemMetrics {
            available: true,
            source: MetricsSource::NodeExporter,
            cpu_percent,
            cpu_cores,
            ram_used_bytes,
            ram_total_bytes,
            swap_used_bytes,
            swap_total_bytes,
            disk_used_bytes,
            disk_total_bytes,
            reason: None,
        },
        cpu_sample,
    )
}

fn finalize_windows_exporter(
    win: WindowsExporterAcc,
    prev_cpu: Option<&CpuSample>,
) -> (SystemMetrics, CpuSample) {
    let cpu_sample = seconds_to_cpu_sample(win.cpu_total_secs, win.cpu_idle_secs);
    let cpu_percent = compute_cpu_delta_percent(prev_cpu, &cpu_sample);
    let cpu_cores = u32::try_from(win.cores.len()).unwrap_or(u32::MAX).max(1);

    let ram_total_bytes = win.mem_total.unwrap_or(0);
    let ram_free_bytes = win.mem_free.unwrap_or(0).min(ram_total_bytes);
    let ram_used_bytes = ram_total_bytes.saturating_sub(ram_free_bytes);

    let (disk_total_bytes, disk_free_bytes) = if let Some(c_total) = win.c_size {
        (c_total, win.c_free.unwrap_or(0).min(c_total))
    } else if let Some((total, free)) = win.volume_order.iter().find_map(|vol| {
        win.volumes_size
            .get(vol)
            .map(|&t| (t, win.volumes_free.get(vol).copied().unwrap_or(0).min(t)))
    }) {
        (total, free)
    } else {
        (0, 0)
    };
    let disk_used_bytes = disk_total_bytes.saturating_sub(disk_free_bytes);

    (
        SystemMetrics {
            available: true,
            source: MetricsSource::WindowsExporter,
            cpu_percent,
            cpu_cores,
            ram_used_bytes,
            ram_total_bytes,
            swap_used_bytes: 0,
            swap_total_bytes: 0,
            disk_used_bytes,
            disk_total_bytes,
            reason: None,
        },
        cpu_sample,
    )
}

fn record_windows_disk(
    volume: Option<&str>,
    bytes: u64,
    c_target: &mut Option<u64>,
    map: &mut HashMap<String, u64>,
    order: Option<&mut Vec<String>>,
) {
    let vol = volume.unwrap_or("");
    if vol.eq_ignore_ascii_case("c:") || vol.eq_ignore_ascii_case("c:\\") {
        *c_target = Some(bytes);
        return;
    }
    if vol.starts_with("HarddiskVolume") || vol.eq_ignore_ascii_case("_Total") || vol == "Total" {
        return;
    }
    let key = vol.to_string();
    if let Some(order_vec) = order {
        if !map.contains_key(&key) {
            order_vec.push(key.clone());
        }
    }
    map.insert(key, bytes);
}

fn seconds_to_cpu_sample(total_secs: f64, idle_secs: f64) -> CpuSample {
    CpuSample {
        total: f64_to_u64_bytes(total_secs * CPU_SECONDS_SCALE),
        idle: f64_to_u64_bytes(idle_secs * CPU_SECONDS_SCALE),
    }
}

fn f64_to_u64_bytes(val: f64) -> u64 {
    if !val.is_finite() || val <= 0.0 {
        return 0;
    }
    if val >= u64::MAX as f64 {
        return u64::MAX;
    }
    val.round() as u64
}

fn find_label<'a>(labels: &'a [(&str, String)], target: &str) -> Option<&'a str> {
    labels
        .iter()
        .find(|(k, _)| *k == target)
        .map(|(_, v)| v.as_str())
}

struct PromSample<'a> {
    name: &'a str,
    labels: Vec<(&'a str, String)>,
    value: f64,
}

fn parse_prometheus_line(line: &str) -> Option<PromSample<'_>> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }

    let name_end = trimmed
        .find(|c: char| c == '{' || c.is_ascii_whitespace())
        .unwrap_or(trimmed.len());
    let name = &trimmed[..name_end];
    if name.is_empty() {
        return None;
    }

    let mut rest = trimmed[name_end..].trim_start();
    let mut labels = Vec::new();

    if let Some(after_open) = rest.strip_prefix('{') {
        let close_idx = find_closing_brace(after_open)?;
        let labels_str = &after_open[..close_idx];
        labels = parse_prometheus_labels(labels_str);
        rest = after_open[close_idx + 1..].trim_start();
    }

    let val_tok = rest.split_whitespace().next()?;
    let val = val_tok.parse::<f64>().ok()?;
    if !val.is_finite() || val < 0.0 {
        return None;
    }

    Some(PromSample {
        name,
        labels,
        value: val,
    })
}

fn find_closing_brace(s: &str) -> Option<usize> {
    let mut in_quotes = false;
    let mut escaped = false;
    for (idx, ch) in s.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_quotes {
            match ch {
                '\\' => escaped = true,
                '"' => in_quotes = false,
                _ => {}
            }
        } else {
            match ch {
                '"' => in_quotes = true,
                '}' => return Some(idx),
                _ => {}
            }
        }
    }
    None
}

fn parse_prometheus_labels(s: &str) -> Vec<(&str, String)> {
    let mut out = Vec::new();
    let mut idx = 0usize;
    let bytes = s.as_bytes();

    while idx < bytes.len() {
        while idx < bytes.len() && (bytes[idx] == b',' || bytes[idx].is_ascii_whitespace()) {
            idx += 1;
        }
        if idx >= bytes.len() {
            break;
        }

        let key_start = idx;
        while idx < bytes.len() && bytes[idx] != b'=' {
            idx += 1;
        }
        if idx >= bytes.len() {
            break;
        }
        let key = s[key_start..idx].trim();
        idx += 1; // skip '='

        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if idx >= bytes.len() || bytes[idx] != b'"' {
            break;
        }
        idx += 1; // skip opening '"'

        let mut val = String::new();
        let mut escaped = false;
        while idx < s.len() {
            let ch = s[idx..].chars().next().unwrap();
            idx += ch.len_utf8();
            if escaped {
                match ch {
                    'n' => val.push('\n'),
                    other => val.push(other),
                }
                escaped = false;
                continue;
            }
            match ch {
                '\\' => escaped = true,
                '"' => break,
                other => val.push(other),
            }
        }
        if !key.is_empty() {
            out.push((key, val));
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_metrics_serializes_with_snake_case_source() {
        let m = SystemMetrics::unavailable(MetricsSource::SshProc, "no /proc");
        let val = serde_json::to_value(&m).unwrap();
        assert_eq!(val["source"], "ssh_proc");
        assert_eq!(val["available"], false);
        assert_eq!(val["reason"], "no /proc");

        assert_eq!(
            serde_json::to_value(MetricsSource::Local).unwrap(),
            "local"
        );
        assert_eq!(
            serde_json::to_value(MetricsSource::NodeExporter).unwrap(),
            "node_exporter"
        );
        assert_eq!(
            serde_json::to_value(MetricsSource::WindowsExporter).unwrap(),
            "windows_exporter"
        );
    }

    #[test]
    fn compute_cpu_delta_percent_handles_none_zero_reset_and_clamping() {
        let s1 = CpuSample {
            total: 1000,
            idle: 800,
        };
        assert_eq!(compute_cpu_delta_percent(None, &s1), 0.0);

        // Zero delta
        assert_eq!(compute_cpu_delta_percent(Some(&s1), &s1), 0.0);

        // Counter reset (total decreased)
        let reset = CpuSample {
            total: 500,
            idle: 400,
        };
        assert_eq!(compute_cpu_delta_percent(Some(&s1), &reset), 0.0);

        // Partial counter reset (idle decreased)
        let idle_reset = CpuSample {
            total: 1100,
            idle: 700,
        };
        assert_eq!(compute_cpu_delta_percent(Some(&s1), &idle_reset), 0.0);

        // Exact 25% active: total +200, idle +150 => active 50/200 = 25%
        let s2 = CpuSample {
            total: 1200,
            idle: 950,
        };
        let pct = compute_cpu_delta_percent(Some(&s1), &s2);
        assert!((pct - 25.0).abs() < 0.01, "expected ~25.0, got {pct}");

        // 100% active
        let full = CpuSample {
            total: 1200,
            idle: 800,
        };
        assert_eq!(compute_cpu_delta_percent(Some(&s1), &full), 100.0);

        // 0% active
        let all_idle = CpuSample {
            total: 1200,
            idle: 1000,
        };
        assert_eq!(compute_cpu_delta_percent(Some(&s1), &all_idle), 0.0);

        // Idle delta exceeds total delta -> clamped to 0.0
        let over_idle = CpuSample {
            total: 1200,
            idle: 1200,
        };
        assert_eq!(compute_cpu_delta_percent(Some(&s1), &over_idle), 0.0);
    }

    #[test]
    fn parse_proc_snapshot_computes_exact_cpu_delta_mem_swap_and_disk() {
        let snap1 = "\
cpu  100 0 50 850 0 0 0 0 0 0
cpu0 25 0 12 213 0 0 0 0 0 0
cpu1 25 0 13 212 0 0 0 0 0 0
cpu2 25 0 12 213 0 0 0 0 0 0
cpu3 25 0 13 212 0 0 0 0 0 0
intr 12345
MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    8192000 kB
SwapTotal:       2097152 kB
SwapFree:        1572864 kB
Filesystem     1024-blocks      Used Available Capacity Mounted on
/dev/sda1        104857600  41943040  57671680      43% /
";

        let (m1, c1) = parse_proc_snapshot(snap1, None).unwrap();
        assert!(m1.available);
        assert_eq!(m1.source, MetricsSource::SshProc);
        assert_eq!(m1.cpu_percent, 0.0);
        assert_eq!(m1.cpu_cores, 4);
        assert_eq!(m1.ram_total_bytes, 16_384_000 * 1024);
        assert_eq!(m1.ram_used_bytes, (16_384_000 - 8_192_000) * 1024);
        assert_eq!(m1.swap_total_bytes, 2_097_152 * 1024);
        assert_eq!(m1.swap_used_bytes, (2_097_152 - 1_572_864) * 1024);
        assert_eq!(m1.disk_total_bytes, 104_857_600 * 1024);
        assert_eq!(m1.disk_used_bytes, 41_943_040 * 1024);
        assert_eq!(c1.total, 1000);
        assert_eq!(c1.idle, 850);

        // Second poll: total=1200 (+200), idle=950 (+100) => 50.0% CPU
        let snap2 = snap1.replace(
            "cpu  100 0 50 850 0 0 0 0 0 0",
            "cpu  175 0 75 950 0 0 0 0 0 0",
        );
        let (m2, c2) = parse_proc_snapshot(&snap2, Some(&c1)).unwrap();
        assert!((m2.cpu_percent - 50.0).abs() < 0.01);

        // Zero delta => 0.0%
        let (m_zero, _) = parse_proc_snapshot(&snap2, Some(&c2)).unwrap();
        assert_eq!(m_zero.cpu_percent, 0.0);

        // Counter reset => 0.0%
        let snap_reset = snap1.replace(
            "cpu  100 0 50 850 0 0 0 0 0 0",
            "cpu  10 0 5 85 0 0 0 0 0 0",
        );
        let (m_reset, _) = parse_proc_snapshot(&snap_reset, Some(&c2)).unwrap();
        assert_eq!(m_reset.cpu_percent, 0.0);
    }

    #[test]
    fn parse_proc_snapshot_supports_legacy_meminfo_fallback_and_optional_df() {
        let snap = "\
cpu  100 0 50 850
MemTotal:       4096000 kB
MemFree:        1024000 kB
Buffers:         256000 kB
Cached:          768000 kB
";
        let (m, _) = parse_proc_snapshot(snap, None).unwrap();
        assert_eq!(m.cpu_cores, 1);
        assert_eq!(m.ram_total_bytes, 4_096_000 * 1024);
        assert_eq!(m.ram_used_bytes, (4_096_000 - 2_048_000) * 1024);
        assert_eq!(m.disk_total_bytes, 0);
        assert_eq!(m.disk_used_bytes, 0);
    }

    #[test]
    fn parse_proc_snapshot_rejects_missing_proc_data() {
        assert!(parse_proc_snapshot("", None).is_err());
        assert!(parse_proc_snapshot("Darwin Kernel Version 24.0.0", None).is_err());
    }

    #[test]
    fn parse_prometheus_metrics_parses_node_exporter_with_cpu_delta() {
        let body1 = r#"
# HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.
# TYPE node_cpu_seconds_total counter
node_cpu_seconds_total{cpu="0",mode="idle"} 450.0
node_cpu_seconds_total{cpu="0",mode="iowait"} 0.0
node_cpu_seconds_total{cpu="0",mode="system"} 20.0
node_cpu_seconds_total{cpu="0",mode="user"} 30.0
node_cpu_seconds_total{cpu="1",mode="idle"} 450.0
node_cpu_seconds_total{cpu="1",mode="iowait"} 0.0
node_cpu_seconds_total{cpu="1",mode="system"} 20.0
node_cpu_seconds_total{cpu="1",mode="user"} 30.0
node_memory_MemTotal_bytes 1.7179869184e+10 1700000000000
node_memory_MemAvailable_bytes 8589934592
node_memory_SwapTotal_bytes 4294967296
node_memory_SwapFree_bytes 3221225472
node_filesystem_size_bytes{device="rootfs",fstype="rootfs",mountpoint="/"} 1000
node_filesystem_avail_bytes{device="rootfs",fstype="rootfs",mountpoint="/"} 500
node_filesystem_size_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 107374182400
node_filesystem_avail_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 64424509440
node_filesystem_size_bytes{device="/dev/sda2",fstype="ext4",mountpoint="/boot"} 1073741824
node_filesystem_avail_bytes{device="/dev/sda2",fstype="ext4",mountpoint="/boot"} 536870912
"#;

        let (m1, c1) = parse_prometheus_metrics(body1, None).unwrap();
        assert!(m1.available);
        assert_eq!(m1.source, MetricsSource::NodeExporter);
        assert_eq!(m1.cpu_percent, 0.0);
        assert_eq!(m1.cpu_cores, 2);
        assert_eq!(m1.ram_total_bytes, 17_179_869_184);
        assert_eq!(m1.ram_used_bytes, 17_179_869_184 - 8_589_934_592);
        assert_eq!(m1.swap_total_bytes, 4_294_967_296);
        assert_eq!(m1.swap_used_bytes, 4_294_967_296 - 3_221_225_472);
        assert_eq!(m1.disk_total_bytes, 107_374_182_400);
        assert_eq!(m1.disk_used_bytes, 107_374_182_400 - 64_424_509_440);

        // +10s total (5s per core): idle +6s (3s per core), user +3s, system +1s => 40% CPU
        let body2 = r#"
node_cpu_seconds_total{cpu="0",mode="idle"} 453.0
node_cpu_seconds_total{cpu="0",mode="iowait"} 0.0
node_cpu_seconds_total{cpu="0",mode="system"} 20.5
node_cpu_seconds_total{cpu="0",mode="user"} 31.5
node_cpu_seconds_total{cpu="1",mode="idle"} 453.0
node_cpu_seconds_total{cpu="1",mode="iowait"} 0.0
node_cpu_seconds_total{cpu="1",mode="system"} 20.5
node_cpu_seconds_total{cpu="1",mode="user"} 31.5
node_memory_MemTotal_bytes 17179869184
node_memory_MemAvailable_bytes 8589934592
node_memory_SwapTotal_bytes 4294967296
node_memory_SwapFree_bytes 3221225472
node_filesystem_size_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 107374182400
node_filesystem_avail_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 64424509440
"#;
        let (m2, _) = parse_prometheus_metrics(body2, Some(&c1)).unwrap();
        assert!(
            (m2.cpu_percent - 40.0).abs() < 0.01,
            "expected ~40.0, got {}",
            m2.cpu_percent
        );
    }

    #[test]
    fn parse_prometheus_metrics_parses_windows_exporter_with_cpu_delta() {
        let body1 = r#"
# HELP windows_cpu_time_total Time that processor spent in different modes (dpc, idle, interrupt, privileged, user)
# TYPE windows_cpu_time_total counter
windows_cpu_time_total{core="0,0",mode="idle"} 400.0
windows_cpu_time_total{core="0,0",mode="privileged"} 40.0
windows_cpu_time_total{core="0,0",mode="user"} 60.0
windows_cpu_time_total{core="0,1",mode="idle"} 400.0
windows_cpu_time_total{core="0,1",mode="privileged"} 40.0
windows_cpu_time_total{core="0,1",mode="user"} 60.0
windows_os_visible_memory_bytes 34359738368
windows_os_physical_memory_free_bytes 12884901888
windows_logical_disk_size_bytes{volume="HarddiskVolume1"} 104857600
windows_logical_disk_free_bytes{volume="HarddiskVolume1"} 52428800
windows_logical_disk_size_bytes{volume="C:"} 536870912000
windows_logical_disk_free_bytes{volume="C:"} 214748364800
windows_logical_disk_size_bytes{volume="D:"} 1099511627776
windows_logical_disk_free_bytes{volume="D:"} 549755813888
"#;

        let (m1, c1) = parse_prometheus_metrics(body1, None).unwrap();
        assert!(m1.available);
        assert_eq!(m1.source, MetricsSource::WindowsExporter);
        assert_eq!(m1.cpu_percent, 0.0);
        assert_eq!(m1.cpu_cores, 2);
        assert_eq!(m1.ram_total_bytes, 34_359_738_368);
        assert_eq!(m1.ram_used_bytes, 34_359_738_368 - 12_884_901_888);
        assert_eq!(m1.swap_total_bytes, 0);
        assert_eq!(m1.swap_used_bytes, 0);
        assert_eq!(m1.disk_total_bytes, 536_870_912_000);
        assert_eq!(m1.disk_used_bytes, 536_870_912_000 - 214_748_364_800);

        // +20s total: idle +15s, active +5s => 25.0% CPU
        let body2 = r#"
windows_cpu_time_total{core="0,0",mode="idle"} 407.5
windows_cpu_time_total{core="0,0",mode="privileged"} 41.0
windows_cpu_time_total{core="0,0",mode="user"} 61.5
windows_cpu_time_total{core="0,1",mode="idle"} 407.5
windows_cpu_time_total{core="0,1",mode="privileged"} 41.0
windows_cpu_time_total{core="0,1",mode="user"} 61.5
windows_os_visible_memory_bytes 34359738368
windows_os_physical_memory_free_bytes 12884901888
windows_logical_disk_size_bytes{volume="C:"} 536870912000
windows_logical_disk_free_bytes{volume="C:"} 214748364800
"#;
        let (m2, _) = parse_prometheus_metrics(body2, Some(&c1)).unwrap();
        assert!(
            (m2.cpu_percent - 25.0).abs() < 0.01,
            "expected ~25.0, got {}",
            m2.cpu_percent
        );
    }

    #[test]
    fn parse_prometheus_metrics_rejects_unrecognized_body() {
        assert!(parse_prometheus_metrics("", None).is_err());
        assert!(parse_prometheus_metrics("<html>404 Not Found</html>", None).is_err());
    }
}
