//! Strictly read-only local session token usage scanners for Antigravity and Codex.
//!
//! - **Antigravity** (`~/.gemini/antigravity`):
//!   Opens `conversation_summaries.db` and `conversations/*.db` strictly read-only
//!   (`SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`), decodes binary Protobuf
//!   usage messages (`steps.metadata.f9` and `gen_metadata.data.f1.f4`), and strictly
//!   separates **Thinking** (`f9`) from **Output** (`f10` or `f3 - f9`) with zero
//!   double counting.
//! - **Codex** (`~/.codex/sessions` & `~/.codex/archived_sessions`):
//!   Reads local rollout `.jsonl` files directly without relying on official quota
//!   endpoints or proxy request logs, deduplicating snapshots and tracking `input`,
//!   `cached_input`, `output`, and `reasoning_output` tokens.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const READ_ONLY_SQLITE_FLAGS: OpenFlags =
    OpenFlags::SQLITE_OPEN_READ_ONLY.union(OpenFlags::SQLITE_OPEN_NO_MUTEX);
const MAX_POSITIVE_INT64: u64 = 0x7fff_ffff_ffff_ffff;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTokenTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub thinking_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub total_tokens: u64,
}

impl LocalTokenTotals {
    fn add(&mut self, other: &Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.thinking_tokens = self.thinking_tokens.saturating_add(other.thinking_tokens);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(other.cache_write_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDailyTokenPoint {
    pub date: String,
    pub turn_count: u64,
    pub totals: LocalTokenTotals,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModelTokenRow {
    pub model: String,
    pub turn_count: u64,
    pub session_count: u64,
    pub totals: LocalTokenTotals,
    pub share_percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionTokenRow {
    pub session_id: String,
    pub title: String,
    pub workspace: String,
    pub primary_model: String,
    pub last_active_at: Option<String>,
    pub turn_count: u64,
    pub totals: LocalTokenTotals,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTokenUsageReport {
    pub source: String,
    pub data_dir: String,
    pub available: bool,
    pub preset: String,
    pub range_start: Option<String>,
    pub range_end: Option<String>,
    pub generated_at: i64,
    pub session_count: u64,
    pub turn_count: u64,
    pub totals: LocalTokenTotals,
    pub daily: Vec<LocalDailyTokenPoint>,
    pub by_model: Vec<LocalModelTokenRow>,
    #[serde(default)]
    pub daily_by_model: BTreeMap<String, BTreeMap<String, LocalTokenTotals>>,
    pub sessions: Vec<LocalSessionTokenRow>,
    pub note: Option<String>,
}

fn preset_cutoff_ms(preset: &str, now: DateTime<Local>) -> Option<i64> {
    let today = now.date_naive();
    let start_date = match preset.trim().to_ascii_lowercase().as_str() {
        "today" => today,
        "7d" => today - chrono::Duration::days(6),
        "30d" => today - chrono::Duration::days(29),
        "month" => NaiveDate::from_ymd_opt(today.year(), today.month(), 1)?,
        _ => return None,
    };
    let naive_dt = start_date.and_hms_opt(0, 0, 0)?;
    Local
        .from_local_datetime(&naive_dt)
        .earliest()
        .map(|dt| dt.timestamp_millis())
}

fn local_date_from_ms(ts_ms: i64) -> Option<String> {
    let dt = DateTime::from_timestamp_millis(ts_ms)?;
    Some(dt.with_timezone(&Local).format("%Y-%m-%d").to_string())
}

fn iso_from_ms(ts_ms: i64) -> Option<String> {
    DateTime::from_timestamp_millis(ts_ms).map(|dt| dt.to_rfc3339())
}

// ============================================================================
// Antigravity Read-Only SQLite + Binary Protobuf Scanner (~/.gemini/antigravity)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedAgUsage {
    model_enum: Option<u64>,
    input_tokens: u64,
    output_tokens: u64,
    thinking_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    total_tokens: u64,
    message_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct ParsedStepMeta {
    timestamp_ms: Option<i64>,
    usage: Option<ParsedAgUsage>,
    fallback_model_enum: Option<u64>,
}

#[derive(Debug, Clone, Default)]
struct ParsedGenMeta {
    step_indices: Vec<usize>,
    model_enum_numeric: Option<u64>,
    model_enum_placeholder: Option<String>,
    response_model: Option<String>,
    usage: Option<ParsedAgUsage>,
}

#[inline]
fn varint_to_count(v: u64) -> u64 {
    if v > MAX_POSITIVE_INT64 {
        0
    } else {
        v
    }
}

fn read_varint(buf: &[u8], offset: usize) -> Option<(u64, usize)> {
    if offset >= buf.len() {
        return None;
    }
    let mut result = 0u64;
    for i in 0..10 {
        let idx = offset.checked_add(i)?;
        if idx >= buf.len() {
            return None;
        }
        let byte = buf[idx];
        if i == 9 {
            if byte > 0x01 {
                return None;
            }
            result |= (byte as u64) << 63;
            return Some((result, idx + 1));
        }
        result |= ((byte & 0x7f) as u64) << (i * 7);
        if (byte & 0x80) == 0 {
            return Some((result, idx + 1));
        }
    }
    None
}

enum WireVal<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn visit_proto<'a>(buf: &'a [u8], mut f: impl FnMut(u32, WireVal<'a>)) {
    let mut offset = 0usize;
    while offset < buf.len() {
        let Some((tag, after_tag)) = read_varint(buf, offset) else {
            break;
        };
        let field_num = tag >> 3;
        let wire_type = (tag & 0x07) as u8;
        if field_num == 0 || field_num > u32::MAX as u64 {
            break;
        }
        match wire_type {
            0 => {
                let Some((val, next)) = read_varint(buf, after_tag) else {
                    break;
                };
                f(field_num as u32, WireVal::Varint(val));
                offset = next;
            }
            1 => {
                let Some(end) = after_tag.checked_add(8) else {
                    break;
                };
                if end > buf.len() {
                    break;
                }
                offset = end;
            }
            2 => {
                let Some((len_u64, after_len)) = read_varint(buf, after_tag) else {
                    break;
                };
                let Ok(len) = usize::try_from(len_u64) else {
                    break;
                };
                let Some(end) = after_len.checked_add(len) else {
                    break;
                };
                if end > buf.len() {
                    break;
                }
                f(field_num as u32, WireVal::Bytes(&buf[after_len..end]));
                offset = end;
            }
            5 => {
                let Some(end) = after_tag.checked_add(4) else {
                    break;
                };
                if end > buf.len() {
                    break;
                }
                offset = end;
            }
            _ => break,
        }
    }
}

fn parse_proto_timestamp_ms(buf: &[u8]) -> Option<i64> {
    let mut secs: Option<u64> = None;
    let mut nanos = 0u64;
    visit_proto(buf, |num, val| {
        if let WireVal::Varint(v) = val {
            match num {
                1 if v > 0 && v <= MAX_POSITIVE_INT64 => secs = Some(v),
                2 if v <= MAX_POSITIVE_INT64 => nanos = v,
                _ => {}
            }
        }
    });
    let s = i64::try_from(secs?).ok()?;
    let ms = i64::try_from(nanos / 1_000_000).ok()?;
    s.checked_mul(1_000)?.checked_add(ms)
}

/// Strictly enforces zero double counting between Thinking (`f9`) and Output (`f10` or `f3 - f9`).
fn parse_ag_usage_proto(buf: &[u8]) -> Option<ParsedAgUsage> {
    if buf.is_empty() {
        return None;
    }
    let mut model_enum: Option<u64> = None;
    let mut input_tokens = 0u64;
    let mut raw_combined_output: Option<u64> = None;
    let mut cache_write_tokens = 0u64;
    let mut cache_read_tokens = 0u64;
    let mut message_id: Option<String> = None;
    let mut thinking_tokens = 0u64;
    let mut response_output_tokens: Option<u64> = None;
    let mut recognized = false;

    visit_proto(buf, |num, val| match (num, val) {
        (1, WireVal::Varint(v)) => {
            recognized = true;
            if v > 0 && v <= MAX_POSITIVE_INT64 {
                model_enum = Some(v);
            }
        }
        (2, WireVal::Varint(v)) => {
            recognized = true;
            input_tokens = varint_to_count(v);
        }
        (3, WireVal::Varint(v)) => {
            recognized = true;
            raw_combined_output = Some(varint_to_count(v));
        }
        (4, WireVal::Varint(v)) => {
            recognized = true;
            cache_write_tokens = varint_to_count(v);
        }
        (5, WireVal::Varint(v)) => {
            recognized = true;
            cache_read_tokens = varint_to_count(v);
        }
        (7, WireVal::Bytes(b)) => {
            recognized = true;
            if let Ok(s) = std::str::from_utf8(b) {
                let t = s.trim();
                if !t.is_empty() {
                    message_id = Some(t.to_string());
                }
            }
        }
        (9, WireVal::Varint(v)) => {
            recognized = true;
            thinking_tokens = varint_to_count(v);
        }
        (10, WireVal::Varint(v)) => {
            recognized = true;
            response_output_tokens = Some(varint_to_count(v));
        }
        _ => {}
    });

    if !recognized {
        return None;
    }

    let output_tokens = response_output_tokens.unwrap_or_else(|| {
        raw_combined_output
            .unwrap_or(0)
            .saturating_sub(thinking_tokens)
    });
    let total_tokens = input_tokens
        .saturating_add(output_tokens)
        .saturating_add(thinking_tokens)
        .saturating_add(cache_read_tokens)
        .saturating_add(cache_write_tokens);

    Some(ParsedAgUsage {
        model_enum,
        input_tokens,
        output_tokens,
        thinking_tokens,
        cache_read_tokens,
        cache_write_tokens,
        total_tokens,
        message_id,
    })
}

fn parse_step_metadata(buf: &[u8]) -> ParsedStepMeta {
    let mut out = ParsedStepMeta::default();
    visit_proto(buf, |num, val| match (num, val) {
        (1, WireVal::Bytes(b)) => {
            if let Some(ts) = parse_proto_timestamp_ms(b) {
                out.timestamp_ms = Some(ts);
            }
        }
        (9, WireVal::Bytes(b)) => {
            if let Some(u) = parse_ag_usage_proto(b) {
                out.usage = Some(u);
            }
        }
        (11, WireVal::Varint(v)) => {
            if v > 0 && v <= MAX_POSITIVE_INT64 {
                out.fallback_model_enum = Some(v);
            }
        }
        _ => {}
    });
    out
}

fn parse_gen_metadata(buf: &[u8]) -> ParsedGenMeta {
    let mut out = ParsedGenMeta::default();
    visit_proto(buf, |num, val| match (num, val) {
        (2, WireVal::Bytes(b)) => {
            let mut off = 0;
            while off < b.len() {
                let Some((v, next)) = read_varint(b, off) else {
                    break;
                };
                if v <= MAX_POSITIVE_INT64 {
                    if let Ok(idx) = usize::try_from(v) {
                        out.step_indices.push(idx);
                    }
                }
                off = next;
            }
        }
        (2, WireVal::Varint(v)) => {
            if v <= MAX_POSITIVE_INT64 {
                if let Ok(idx) = usize::try_from(v) {
                    out.step_indices.push(idx);
                }
            }
        }
        (1, WireVal::Bytes(inner)) => {
            visit_proto(inner, |inner_num, inner_val| match (inner_num, inner_val) {
                (3, WireVal::Varint(v)) => {
                    if v > 0 && v <= MAX_POSITIVE_INT64 {
                        out.model_enum_numeric = Some(v);
                    }
                }
                (4, WireVal::Bytes(u_buf)) => {
                    if let Some(u) = parse_ag_usage_proto(u_buf) {
                        out.usage = Some(u);
                    }
                }
                (19, WireVal::Bytes(rm_buf)) => {
                    if let Ok(s) = std::str::from_utf8(rm_buf) {
                        let t = s.trim();
                        if !t.is_empty() {
                            out.response_model = Some(t.to_string());
                        }
                    }
                }
                (20, WireVal::Bytes(kv_buf)) => {
                    let mut key: Option<&str> = None;
                    let mut value: Option<&str> = None;
                    visit_proto(kv_buf, |knum, kval| match (knum, kval) {
                        (1, WireVal::Bytes(kb)) => key = std::str::from_utf8(kb).ok(),
                        (2, WireVal::Bytes(vb)) => value = std::str::from_utf8(vb).ok(),
                        _ => {}
                    });
                    if key == Some("model_enum") {
                        if let Some(v) = value.map(str::trim).filter(|s| !s.is_empty()) {
                            out.model_enum_placeholder = Some(v.to_string());
                        }
                    }
                }
                _ => {}
            });
        }
        _ => {}
    });
    out
}

fn resolve_ag_model_name(
    response_model: Option<&str>,
    placeholder: Option<&str>,
    numeric_enum: Option<u64>,
) -> String {
    if let Some(rm) = response_model.map(str::trim).filter(|s| !s.is_empty()) {
        return rm.to_string();
    }
    let key = placeholder
        .map(|s| s.trim().to_string())
        .or_else(|| numeric_enum.map(|n| n.to_string()));
    if let Some(k) = key.as_deref() {
        let mapped = match k {
            "246" | "327" | "331" => Some("gemini-2.5-pro"),
            "281" | "282" => Some("claude-sonnet-4"),
            "290" | "291" => Some("claude-opus-4"),
            "312" | "313" | "329" | "332" => Some("gemini-2.5-flash"),
            "330" => Some("gemini-2.5-flash-lite"),
            "333" | "334" => Some("claude-sonnet-4-5-thinking"),
            "340" | "341" => Some("claude-haiku-4-5"),
            "342" | "MODEL_OPENAI_GPT_OSS_120B_MEDIUM" => Some("gpt-oss-120b-medium"),
            "1007" | "MODEL_PLACEHOLDER_M7" => Some("gemini-3-pro-high"),
            "1008" | "MODEL_PLACEHOLDER_M8" => Some("gemini-3-pro-low"),
            "1012" | "MODEL_PLACEHOLDER_M12" => Some("claude-opus-4-5-thinking"),
            "1018" | "MODEL_PLACEHOLDER_M18" => Some("gemini-3-flash"),
            "1026" | "MODEL_PLACEHOLDER_M26" => Some("claude-opus-4-6-thinking"),
            "1035" | "MODEL_PLACEHOLDER_M35" => Some("claude-sonnet-4-6-thinking"),
            "1036" | "MODEL_PLACEHOLDER_M36" => Some("gemini-3.1-pro-low"),
            "1037" | "MODEL_PLACEHOLDER_M37" => Some("gemini-3.1-pro-high"),
            "1318" | "1319" | "1320" | "MODEL_PLACEHOLDER_M318" | "MODEL_PLACEHOLDER_M319"
            | "MODEL_PLACEHOLDER_M320" => Some("gemini-3.8-flash-high"),
            "1322" | "MODEL_PLACEHOLDER_M322" => Some("gemini-3.8-flash-tiered"),
            "1400" | "MODEL_PLACEHOLDER_M400" => Some("claude-opus-5-5-low"),
            "1401" | "MODEL_PLACEHOLDER_M401" => Some("claude-opus-5-5-medium"),
            "1402" | "MODEL_PLACEHOLDER_M402" => Some("claude-opus-5-5-high"),
            "1403" | "MODEL_PLACEHOLDER_M403" => Some("claude-sonnet-5-5-low"),
            "1404" | "MODEL_PLACEHOLDER_M404" => Some("claude-sonnet-5-5-medium"),
            "1405" | "MODEL_PLACEHOLDER_M405" => Some("claude-sonnet-5-5-high"),
            "1417" | "MODEL_PLACEHOLDER_M417" => Some("gemini-4-argon-high"),
            "1418" | "MODEL_PLACEHOLDER_M418" => Some("gemini-4-argon-medium"),
            "1419" | "MODEL_PLACEHOLDER_M419" => Some("gemini-4-argon-low"),
            "1427" | "1670" | "MODEL_PLACEHOLDER_M427" | "MODEL_PLACEHOLDER_M670" => {
                Some("gemini-4-carbon-high")
            }
            "1437" | "MODEL_PLACEHOLDER_M437" => Some("gemini-4-neon-high"),
            "1438" | "MODEL_PLACEHOLDER_M438" => Some("gemini-4-neon-medium"),
            "1525" | "1530" | "MODEL_PLACEHOLDER_M525" | "MODEL_PLACEHOLDER_M530" => {
                Some("gemini-4-hydrogen-high")
            }
            "1526" | "MODEL_PLACEHOLDER_M526" => Some("gemini-4-hydrogen-medium"),
            "1527" | "MODEL_PLACEHOLDER_M527" => Some("gemini-4-hydrogen-low"),
            "1528" | "1578" | "MODEL_PLACEHOLDER_M528" | "MODEL_PLACEHOLDER_M578" => {
                Some("gemini-4-hydrogen")
            }
            "1531" | "MODEL_PLACEHOLDER_M531" => Some("gemini-4-hydrogen-xhigh"),
            "1667" | "MODEL_PLACEHOLDER_M667" => Some("gemini-pro-orchestrator"),
            "1668" | "1681" | "MODEL_PLACEHOLDER_M668" | "MODEL_PLACEHOLDER_M681" => {
                Some("gemini-argon-orchestrator")
            }
            "1669" | "MODEL_PLACEHOLDER_M669" => Some("gemini-flash-worker-agy"),
            _ => None,
        };
        if let Some(name) = mapped {
            return name.to_string();
        }
        return format!("model-{k}");
    }
    "unknown".to_string()
}

pub fn default_antigravity_data_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("ANTIGRAVITY_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".gemini")
        .join("antigravity")
}

struct AgSummaryMeta {
    title: String,
    workspace: String,
    last_modified_ms: Option<i64>,
}

fn load_ag_summaries(data_dir: &Path) -> HashMap<String, AgSummaryMeta> {
    let mut out = HashMap::new();
    let db_path = data_dir.join("conversation_summaries.db");
    if !db_path.is_file() {
        return out;
    }
    let Ok(conn) = Connection::open_with_flags(&db_path, READ_ONLY_SQLITE_FLAGS) else {
        return out;
    };
    let _ = conn.busy_timeout(Duration::from_millis(80));
    let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, title, last_modified_time, workspace_uris FROM conversation_summaries",
    ) else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0).unwrap_or_default(),
            row.get::<_, Option<String>>(1).unwrap_or(None).unwrap_or_default(),
            row.get::<_, Option<i64>>(2).unwrap_or(None),
            row.get::<_, Option<String>>(3).unwrap_or(None).unwrap_or_default(),
        ))
    }) else {
        return out;
    };
    for (id, title, raw_ts, ws_raw) in rows.flatten() {
        if id.is_empty() {
            continue;
        }
        let ts_ms = raw_ts.map(|v| if v.abs() < 10_000_000_000 { v * 1000 } else { v });
        let workspace = ws_raw
            .split([',', '\n'])
            .next()
            .unwrap_or("")
            .trim()
            .trim_start_matches("file:///")
            .trim_start_matches("file://")
            .to_string();
        out.insert(
            id,
            AgSummaryMeta {
                title: title.trim().to_string(),
                workspace,
                last_modified_ms: ts_ms,
            },
        );
    }
    out
}

pub fn scan_antigravity_local_usage(preset: &str) -> LocalTokenUsageReport {
    scan_antigravity_local_usage_in(&default_antigravity_data_dir(), preset)
}

pub fn scan_antigravity_local_usage_in(data_dir: &Path, preset: &str) -> LocalTokenUsageReport {
    let now_local = Local::now();
    let cutoff_ms = preset_cutoff_ms(preset, now_local);
    let conversations_dir = data_dir.join("conversations");

    if !conversations_dir.is_dir() {
        return LocalTokenUsageReport {
            source: "antigravity".to_string(),
            data_dir: data_dir.to_string_lossy().to_string(),
            available: false,
            preset: preset.to_string(),
            range_start: cutoff_ms.and_then(local_date_from_ms),
            range_end: Some(now_local.format("%Y-%m-%d").to_string()),
            generated_at: Utc::now().timestamp_millis(),
            session_count: 0,
            turn_count: 0,
            totals: LocalTokenTotals::default(),
            daily: Vec::new(),
            by_model: Vec::new(),
            daily_by_model: BTreeMap::new(),
            sessions: Vec::new(),
            note: Some("未在本机找到 ~/.gemini/antigravity/conversations 会话数据库".to_string()),
        };
    }

    let summaries = load_ag_summaries(data_dir);
    let mut grand_totals = LocalTokenTotals::default();
    let mut total_turns = 0u64;
    let mut daily_map: HashMap<String, (u64, LocalTokenTotals)> = HashMap::new();
    let mut model_map: HashMap<String, (u64, HashSet<String>, LocalTokenTotals)> = HashMap::new();
    let mut daily_model_map: BTreeMap<String, BTreeMap<String, LocalTokenTotals>> = BTreeMap::new();
    let mut sessions = Vec::new();
    let mut global_seen_msg_ids: HashSet<String> = HashSet::new();

    let Ok(entries) = fs::read_dir(&conversations_dir) else {
        return LocalTokenUsageReport {
            source: "antigravity".to_string(),
            data_dir: data_dir.to_string_lossy().to_string(),
            available: false,
            preset: preset.to_string(),
            range_start: cutoff_ms.and_then(local_date_from_ms),
            range_end: Some(now_local.format("%Y-%m-%d").to_string()),
            generated_at: Utc::now().timestamp_millis(),
            session_count: 0,
            turn_count: 0,
            totals: LocalTokenTotals::default(),
            daily: Vec::new(),
            by_model: Vec::new(),
            daily_by_model: BTreeMap::new(),
            sessions: Vec::new(),
            note: Some("无法读取 Antigravity 会话目录".to_string()),
        };
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("db") {
            continue;
        }
        let Some(conv_id) = path.file_stem().and_then(|s| s.to_str()).map(String::from) else {
            continue;
        };
        let file_mtime_ms = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);

        // Quick skip if file mtime is older than cutoff
        if let (Some(cutoff), Some(mtime)) = (cutoff_ms, file_mtime_ms) {
            if mtime < cutoff {
                continue;
            }
        }

        let Ok(conn) = Connection::open_with_flags(&path, READ_ONLY_SQLITE_FLAGS) else {
            continue;
        };
        let _ = conn.busy_timeout(Duration::from_millis(60));

        // 1. Parse gen_metadata keyed by step index
        let mut gen_by_step: HashMap<usize, ParsedGenMeta> = HashMap::new();
        if let Ok(mut stmt) = conn.prepare("SELECT data FROM gen_metadata") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0)) {
                for blob in rows.flatten() {
                    let parsed = parse_gen_metadata(&blob);
                    for &idx in &parsed.step_indices {
                        gen_by_step.insert(idx, parsed.clone());
                    }
                }
            }
        }

        // 2. Scan steps strictly read-only
        let mut conv_totals = LocalTokenTotals::default();
        let mut conv_turns = 0u64;
        let mut conv_model_counts: HashMap<String, u64> = HashMap::new();
        let mut conv_last_ts = summaries
            .get(&conv_id)
            .and_then(|s| s.last_modified_ms)
            .or(file_mtime_ms);
        let mut last_step_ts = file_mtime_ms;

        if let Ok(mut stmt) = conn.prepare("SELECT idx, metadata FROM steps ORDER BY idx ASC") {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0).unwrap_or(0) as usize,
                    row.get::<_, Option<Vec<u8>>>(1).unwrap_or(None),
                ))
            }) {
                for (idx, meta_blob) in rows.flatten() {
                    let step_meta = meta_blob
                        .as_deref()
                        .map(parse_step_metadata)
                        .unwrap_or_default();
                    if let Some(ts) = step_meta.timestamp_ms {
                        last_step_ts = Some(ts);
                    }
                    let gen_meta = gen_by_step.get(&idx);

                    let usage = step_meta
                        .usage
                        .as_ref()
                        .or_else(|| gen_meta.and_then(|g| g.usage.as_ref()));
                    let Some(usage) = usage else {
                        continue;
                    };
                    if usage.total_tokens == 0 {
                        continue;
                    }

                    // Deduplicate forked/inherited turns across conversations by message_id
                    if let Some(msg_id) = usage.message_id.as_ref() {
                        if !global_seen_msg_ids.insert(msg_id.clone()) {
                            continue;
                        }
                    }

                    let ts_ms = step_meta.timestamp_ms.or(last_step_ts).or(file_mtime_ms);
                    if let (Some(cutoff), Some(ts)) = (cutoff_ms, ts_ms) {
                        if ts < cutoff {
                            continue;
                        }
                    }
                    if let Some(ts) = ts_ms {
                        conv_last_ts = Some(conv_last_ts.map_or(ts, |prev| prev.max(ts)));
                    }

                    let model = resolve_ag_model_name(
                        gen_meta.and_then(|g| g.response_model.as_deref()),
                        gen_meta.and_then(|g| g.model_enum_placeholder.as_deref()),
                        usage
                            .model_enum
                            .or_else(|| gen_meta.and_then(|g| g.model_enum_numeric))
                            .or(step_meta.fallback_model_enum),
                    );

                    let t = LocalTokenTotals {
                        input_tokens: usage.input_tokens,
                        output_tokens: usage.output_tokens,
                        thinking_tokens: usage.thinking_tokens,
                        cache_read_tokens: usage.cache_read_tokens,
                        cache_write_tokens: usage.cache_write_tokens,
                        total_tokens: usage.total_tokens,
                    };

                    conv_totals.add(&t);
                    conv_turns += 1;
                    grand_totals.add(&t);
                    total_turns += 1;
                    *conv_model_counts.entry(model.clone()).or_insert(0) += t.total_tokens;

                    if let Some(date) = ts_ms.and_then(local_date_from_ms) {
                        let day_entry = daily_map.entry(date.clone()).or_default();
                        day_entry.0 += 1;
                        day_entry.1.add(&t);
                        daily_model_map
                            .entry(date)
                            .or_default()
                            .entry(model.clone())
                            .or_default()
                            .add(&t);
                    }

                    let model_entry = model_map.entry(model).or_default();
                    model_entry.0 += 1;
                    model_entry.1.insert(conv_id.clone());
                    model_entry.2.add(&t);
                }
            }
        }

        if conv_turns > 0 {
            let primary_model = conv_model_counts
                .into_iter()
                .max_by_key(|(_, total)| *total)
                .map(|(m, _)| m)
                .unwrap_or_else(|| "unknown".to_string());
            let summary_meta = summaries.get(&conv_id);
            let title = summary_meta
                .map(|s| s.title.clone())
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| conv_id.chars().take(12).collect());
            let workspace = summary_meta.map(|s| s.workspace.clone()).unwrap_or_default();

            sessions.push(LocalSessionTokenRow {
                session_id: conv_id,
                title,
                workspace,
                primary_model,
                last_active_at: conv_last_ts.and_then(iso_from_ms),
                turn_count: conv_turns,
                totals: conv_totals,
            });
        }
    }

    finalize_report(
        "antigravity",
        data_dir,
        preset,
        cutoff_ms,
        now_local,
        grand_totals,
        total_turns,
        daily_map,
        model_map,
        daily_model_map,
        sessions,
    )
}

// ============================================================================
// Codex Read-Only Local Session JSONL Scanner (~/.codex/sessions)
// ============================================================================

pub fn default_codex_home_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("CODEX_HOME") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".codex")
}

fn collect_jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct CodexUsageSnap {
    input: u64,
    cached_input: u64,
    output: u64,
    reasoning_output: u64,
    total: u64,
}

fn parse_codex_usage_obj(obj: Option<&Value>) -> Option<CodexUsageSnap> {
    let obj = obj?.as_object()?;
    let get = |k: &str| obj.get(k).and_then(Value::as_u64).unwrap_or(0);
    let input = get("input_tokens");
    let cached_input = get("cached_input_tokens");
    let output = get("output_tokens");
    let reasoning_output = get("reasoning_output_tokens");
    let total = obj
        .get("total_tokens")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| input.saturating_add(output));
    Some(CodexUsageSnap {
        input,
        cached_input,
        output,
        reasoning_output,
        total,
    })
}

fn parse_iso_ms(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn scan_codex_local_usage(preset: &str) -> LocalTokenUsageReport {
    scan_codex_local_usage_in(&default_codex_home_dir(), preset)
}

fn wb_totals(v: &Value) -> LocalTokenTotals {
    let n = |key| v.get(key).and_then(Value::as_u64).unwrap_or(0);
    LocalTokenTotals { input_tokens: n("uncachedInput"), output_tokens: n("output"),
        thinking_tokens: 0, cache_read_tokens: n("cacheRead"), cache_write_tokens: n("cacheWrite"), total_tokens: n("total") }
}

pub fn scan_workbuddy_local_usage(preset: &str) -> Vec<LocalTokenUsageReport> {
    let days = match preset { "today" => Some(1), "7d" => Some(7), "30d" => Some(30), _ => None };
    let stats = wb_switch_core::modules::token_stats::get_statistics(days);
    let empty = Vec::new();
    stats["sources"].as_array().unwrap_or(&empty).iter().map(|s| {
        let array = |key: &str| s.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
        let num = |v: &Value, key: &str| v.get(key).and_then(Value::as_u64).unwrap_or(0);
        let string = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        let totals = wb_totals(&s["summary"]);
        let mut daily: Vec<_> = array("daily").iter().map(|v| LocalDailyTokenPoint { date: string(v, "key"), turn_count: num(v, "records"), totals: wb_totals(v) }).collect();
        daily.sort_by(|a,b| a.date.cmp(&b.date));
        let by_model = array("models").iter().map(|v| { let t = wb_totals(v); LocalModelTokenRow { model: string(v, "key"), turn_count: num(v, "records"), session_count: 0, share_percent: if totals.total_tokens > 0 { t.total_tokens as f64 * 100.0 / totals.total_tokens as f64 } else { 0.0 }, totals: t } }).collect();
        let sessions: Vec<_> = array("sessions").iter().map(|v| LocalSessionTokenRow { session_id: string(v, "sessionId"), title: string(v, "sessionId"), workspace: string(v, "project"), primary_model: "—".into(), last_active_at: None, turn_count: num(v, "records"), totals: wb_totals(v) }).collect();
        let mut daily_by_model: BTreeMap<String, BTreeMap<String, LocalTokenTotals>> = BTreeMap::new();
        if let Some(models) = s["dailyByModel"].as_object() { for (model, points) in models { if let Some(points) = points.as_array() { for point in points { daily_by_model.entry(string(point, "key")).or_default().insert(model.clone(), wb_totals(point)); } } } }
        LocalTokenUsageReport { source: string(s, "source"), data_dir: String::new(), available: num(s, "filesScanned") > 0, preset: preset.into(), range_start: daily.first().map(|d| d.date.clone()), range_end: daily.last().map(|d| d.date.clone()), generated_at: stats["generatedAt"].as_i64().unwrap_or_default(), session_count: sessions.len() as u64, turn_count: num(&s["summary"], "records"), totals, daily, by_model, daily_by_model, sessions, note: None }
    }).collect()
}

#[tauri::command]
pub async fn get_workbuddy_local_token_usage(preset: Option<String>) -> Result<LocalTokenUsageReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let preset = preset.unwrap_or_else(|| "30d".into());
        merge_workbuddy_reports(scan_workbuddy_local_usage(&preset), &preset)
    }).await.map_err(|e| e.to_string())
}

fn merge_workbuddy_reports(reports: Vec<LocalTokenUsageReport>, preset: &str) -> LocalTokenUsageReport {
    let mut totals = LocalTokenTotals::default();
    let mut daily: BTreeMap<String, LocalDailyTokenPoint> = BTreeMap::new();
    let mut models: BTreeMap<String, LocalModelTokenRow> = BTreeMap::new();
    let mut daily_by_model: BTreeMap<String, BTreeMap<String, LocalTokenTotals>> = BTreeMap::new();
    let mut sessions = Vec::new();
    let mut available = false;
    let mut session_count = 0u64;
    let mut turn_count = 0u64;
    for report in reports {
        available |= report.available;
        totals.add(&report.totals);
        session_count = session_count.saturating_add(report.session_count);
        turn_count = turn_count.saturating_add(report.turn_count);
        for point in report.daily {
            let entry = daily.entry(point.date.clone()).or_insert_with(|| LocalDailyTokenPoint { date: point.date.clone(), turn_count: 0, totals: LocalTokenTotals::default() });
            entry.turn_count = entry.turn_count.saturating_add(point.turn_count);
            entry.totals.add(&point.totals);
        }
        for row in report.by_model {
            let entry = models.entry(row.model.clone()).or_insert_with(|| LocalModelTokenRow { model: row.model.clone(), turn_count: 0, session_count: 0, totals: LocalTokenTotals::default(), share_percent: 0.0 });
            entry.turn_count = entry.turn_count.saturating_add(row.turn_count);
            entry.session_count = entry.session_count.saturating_add(row.session_count);
            entry.totals.add(&row.totals);
        }
        for (date, values) in report.daily_by_model { for (model, value) in values { daily_by_model.entry(date.clone()).or_default().entry(model).or_default().add(&value); } }
        sessions.extend(report.sessions.into_iter().map(|mut session| { session.session_id = format!("{}:{}", report.source, session.session_id); session }));
    }
    let mut by_model: Vec<_> = models.into_values().collect();
    for row in &mut by_model { row.share_percent = if totals.total_tokens > 0 { row.totals.total_tokens as f64 * 100.0 / totals.total_tokens as f64 } else { 0.0 }; }
    by_model.sort_by_key(|row| std::cmp::Reverse(row.totals.total_tokens));
    sessions.sort_by_key(|row| std::cmp::Reverse(row.totals.total_tokens));
    let daily: Vec<_> = daily.into_values().collect();
    LocalTokenUsageReport { source: "workbuddy".into(), data_dir: String::new(), available, preset: preset.into(), range_start: daily.first().map(|d| d.date.clone()), range_end: daily.last().map(|d| d.date.clone()), generated_at: Utc::now().timestamp_millis(), session_count, turn_count, totals, daily, by_model, daily_by_model, sessions, note: if available { None } else { Some("未找到本机 WorkBuddy 会话日志".into()) } }
}

pub fn scan_codex_local_usage_in(codex_dir: &Path, preset: &str) -> LocalTokenUsageReport {
    let now_local = Local::now();
    let cutoff_ms = preset_cutoff_ms(preset, now_local);

    let mut files = Vec::new();
    for sub in ["sessions", "archived_sessions"] {
        let d = codex_dir.join(sub);
        if d.is_dir() {
            collect_jsonl_files(&d, &mut files);
        }
    }

    if files.is_empty() {
        return LocalTokenUsageReport {
            source: "codex".to_string(),
            data_dir: codex_dir.to_string_lossy().to_string(),
            available: codex_dir.is_dir(),
            preset: preset.to_string(),
            range_start: cutoff_ms.and_then(local_date_from_ms),
            range_end: Some(now_local.format("%Y-%m-%d").to_string()),
            generated_at: Utc::now().timestamp_millis(),
            session_count: 0,
            turn_count: 0,
            totals: LocalTokenTotals::default(),
            daily: Vec::new(),
            by_model: Vec::new(),
            daily_by_model: BTreeMap::new(),
            sessions: Vec::new(),
            note: Some("未在 ~/.codex/sessions 中找到本机 Codex 会话日志".to_string()),
        };
    }

    let mut grand_totals = LocalTokenTotals::default();
    let mut total_turns = 0u64;
    let mut daily_map: HashMap<String, (u64, LocalTokenTotals)> = HashMap::new();
    let mut model_map: HashMap<String, (u64, HashSet<String>, LocalTokenTotals)> = HashMap::new();
    let mut daily_model_map: BTreeMap<String, BTreeMap<String, LocalTokenTotals>> = BTreeMap::new();
    let mut sessions = Vec::new();

    for path in files {
        let file_mtime_ms = fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);

        if let (Some(cutoff), Some(mtime)) = (cutoff_ms, file_mtime_ms) {
            if mtime < cutoff {
                continue;
            }
        }

        let Ok(file) = File::open(&path) else {
            continue;
        };
        let reader = BufReader::new(file);

        let fallback_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("session")
            .to_string();
        let mut session_id = fallback_id.clone();
        let mut workspace = String::new();
        let mut current_model = "codex".to_string();
        let mut session_totals = LocalTokenTotals::default();
        let mut session_turns = 0u64;
        let mut session_model_counts: HashMap<String, u64> = HashMap::new();
        let mut session_last_ts = file_mtime_ms;

        let mut last_sig: Option<(Option<CodexUsageSnap>, Option<CodexUsageSnap>)> = None;
        let mut prev_total = CodexUsageSnap::default();

        for line in reader.lines().map_while(Result::ok) {
            if line.is_empty() {
                continue;
            }
            if !line.contains("\"token_count\"")
                && !line.contains("\"session_meta\"")
                && !line.contains("\"turn_context\"")
            {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let entry_type = val.get("type").and_then(Value::as_str).unwrap_or("");
            let payload = val.get("payload");

            match entry_type {
                "session_meta" => {
                    if let Some(p) = payload {
                        if let Some(id) = p.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            session_id = id.to_string();
                        }
                        if let Some(cwd) = p.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            workspace = cwd.to_string();
                        }
                    }
                }
                "turn_context" => {
                    if let Some(m) = payload
                        .and_then(|p| p.get("model"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                    {
                        current_model = m.trim().to_string();
                    }
                }
                "event_msg" => {
                    let Some(p) = payload else {
                        continue;
                    };
                    if p.get("type").and_then(Value::as_str) != Some("token_count") {
                        continue;
                    }
                    let Some(info) = p.get("info") else {
                        continue;
                    };
                    let total_snap = parse_codex_usage_obj(info.get("total_token_usage"));
                    let last_snap = parse_codex_usage_obj(info.get("last_token_usage"));
                    if total_snap.is_none() && last_snap.is_none() {
                        continue;
                    }

                    // Deduplicate repeated identical snapshots
                    let sig = (total_snap, last_snap);
                    if last_sig == Some(sig) {
                        continue;
                    }
                    last_sig = Some(sig);

                    let delta = if let Some(last) = last_snap {
                        if let Some(tot) = total_snap {
                            prev_total = tot;
                        }
                        last
                    } else if let Some(tot) = total_snap {
                        let d = CodexUsageSnap {
                            input: tot.input.saturating_sub(prev_total.input),
                            cached_input: tot.cached_input.saturating_sub(prev_total.cached_input),
                            output: tot.output.saturating_sub(prev_total.output),
                            reasoning_output: tot
                                .reasoning_output
                                .saturating_sub(prev_total.reasoning_output),
                            total: tot.total.saturating_sub(prev_total.total),
                        };
                        prev_total = tot;
                        d
                    } else {
                        continue;
                    };

                    if delta.total == 0 && delta.input == 0 && delta.output == 0 {
                        continue;
                    }

                    let ts_ms = parse_iso_ms(val.get("timestamp").and_then(Value::as_str))
                        .or(file_mtime_ms);
                    if let (Some(cutoff), Some(ts)) = (cutoff_ms, ts_ms) {
                        if ts < cutoff {
                            continue;
                        }
                    }
                    if let Some(ts) = ts_ms {
                        session_last_ts = Some(session_last_ts.map_or(ts, |prev| prev.max(ts)));
                    }

                    let non_cached_input = delta.input.saturating_sub(delta.cached_input);
                    let visible_output = delta.output.saturating_sub(delta.reasoning_output);
                    let total = delta.total.max(
                        non_cached_input
                            .saturating_add(delta.cached_input)
                            .saturating_add(visible_output)
                            .saturating_add(delta.reasoning_output),
                    );
                    let t = LocalTokenTotals {
                        input_tokens: non_cached_input,
                        output_tokens: visible_output,
                        thinking_tokens: delta.reasoning_output,
                        cache_read_tokens: delta.cached_input,
                        cache_write_tokens: 0,
                        total_tokens: total,
                    };

                    session_totals.add(&t);
                    session_turns += 1;
                    grand_totals.add(&t);
                    total_turns += 1;
                    *session_model_counts.entry(current_model.clone()).or_insert(0) += t.total_tokens;

                    if let Some(date) = ts_ms.and_then(local_date_from_ms) {
                        let day_entry = daily_map.entry(date.clone()).or_default();
                        day_entry.0 += 1;
                        day_entry.1.add(&t);
                        daily_model_map
                            .entry(date)
                            .or_default()
                            .entry(current_model.clone())
                            .or_default()
                            .add(&t);
                    }

                    let model_entry = model_map.entry(current_model.clone()).or_default();
                    model_entry.0 += 1;
                    model_entry.1.insert(session_id.clone());
                    model_entry.2.add(&t);
                }
                _ => {}
            }
        }

        if session_turns > 0 {
            let primary_model = session_model_counts
                .into_iter()
                .max_by_key(|(_, total)| *total)
                .map(|(m, _)| m)
                .unwrap_or_else(|| current_model.clone());
            let title = Path::new(&workspace)
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .map(|s| format!("{s} · {}", &session_id[..session_id.len().min(8)]))
                .unwrap_or_else(|| session_id.chars().take(16).collect());

            sessions.push(LocalSessionTokenRow {
                session_id,
                title,
                workspace,
                primary_model,
                last_active_at: session_last_ts.and_then(iso_from_ms),
                turn_count: session_turns,
                totals: session_totals,
            });
        }
    }

    finalize_report(
        "codex",
        codex_dir,
        preset,
        cutoff_ms,
        now_local,
        grand_totals,
        total_turns,
        daily_map,
        model_map,
        daily_model_map,
        sessions,
    )
}

#[allow(clippy::too_many_arguments)]
fn finalize_report(
    source: &str,
    data_dir: &Path,
    preset: &str,
    cutoff_ms: Option<i64>,
    now_local: DateTime<Local>,
    grand_totals: LocalTokenTotals,
    total_turns: u64,
    daily_map: HashMap<String, (u64, LocalTokenTotals)>,
    model_map: HashMap<String, (u64, HashSet<String>, LocalTokenTotals)>,
    daily_by_model: BTreeMap<String, BTreeMap<String, LocalTokenTotals>>,
    mut sessions: Vec<LocalSessionTokenRow>,
) -> LocalTokenUsageReport {
    let mut daily: Vec<LocalDailyTokenPoint> = daily_map
        .into_iter()
        .map(|(date, (turn_count, totals))| LocalDailyTokenPoint {
            date,
            turn_count,
            totals,
        })
        .collect();
    daily.sort_by(|a, b| a.date.cmp(&b.date));

    let total_all = grand_totals.total_tokens as f64;
    let mut by_model: Vec<LocalModelTokenRow> = model_map
        .into_iter()
        .map(|(model, (turn_count, sess_set, totals))| {
            let share_percent = if total_all > 0.0 {
                (totals.total_tokens as f64 / total_all) * 100.0
            } else {
                0.0
            };
            LocalModelTokenRow {
                model,
                turn_count,
                session_count: sess_set.len() as u64,
                totals,
                share_percent,
            }
        })
        .collect();
    by_model.sort_by(|a, b| b.totals.total_tokens.cmp(&a.totals.total_tokens));

    sessions.sort_by(|a, b| b.last_active_at.cmp(&a.last_active_at));
    let session_count = sessions.len() as u64;
    sessions.truncate(50);

    LocalTokenUsageReport {
        source: source.to_string(),
        data_dir: data_dir.to_string_lossy().to_string(),
        available: true,
        preset: preset.to_string(),
        range_start: cutoff_ms
            .and_then(local_date_from_ms)
            .or_else(|| daily.first().map(|d| d.date.clone())),
        range_end: Some(now_local.format("%Y-%m-%d").to_string()),
        generated_at: Utc::now().timestamp_millis(),
        session_count,
        turn_count: total_turns,
        totals: grand_totals,
        daily,
        by_model,
        daily_by_model,
        sessions,
        note: None,
    }
}

#[tauri::command]
pub async fn get_antigravity_local_token_usage(
    preset: Option<String>,
) -> Result<LocalTokenUsageReport, String> {
    let p = preset.unwrap_or_else(|| "30d".to_string());
    tauri::async_runtime::spawn_blocking(move || scan_antigravity_local_usage(&p))
        .await
        .map_err(|e| format!("Antigravity 本机 Token 扫描失败: {e}"))
}

#[tauri::command]
pub async fn get_codex_local_token_usage(
    preset: Option<String>,
) -> Result<LocalTokenUsageReport, String> {
    let p = preset.unwrap_or_else(|| "30d".to_string());
    tauri::async_runtime::spawn_blocking(move || scan_codex_local_usage(&p))
        .await
        .map_err(|e| format!("Codex 本机 Token 扫描失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workbuddy_sources_merge_daily_and_models_without_losing_sessions() {
        let source = |name: &str, value: u64| {
            let totals = LocalTokenTotals { input_tokens: value, total_tokens: value, ..Default::default() };
            LocalTokenUsageReport { source: name.into(), data_dir: String::new(), available: true, preset: "7d".into(), range_start: None, range_end: None, generated_at: 0, session_count: 1, turn_count: 1, totals: totals.clone(), daily: vec![LocalDailyTokenPoint { date: "2026-12-24".into(), turn_count: 1, totals: totals.clone() }], by_model: vec![LocalModelTokenRow { model: "model".into(), turn_count: 1, session_count: 0, totals: totals.clone(), share_percent: 100.0 }], daily_by_model: BTreeMap::from([("2026-12-24".into(), BTreeMap::from([("model".into(), totals.clone())]))]), sessions: vec![LocalSessionTokenRow { session_id: "same".into(), title: "same".into(), workspace: String::new(), primary_model: "—".into(), last_active_at: None, turn_count: 1, totals }], note: None }
        };
        let report = merge_workbuddy_reports(vec![source("workbuddy", 10), source("workbuddy-ai", 20)], "7d");
        assert_eq!(report.totals.total_tokens, 30);
        assert_eq!(report.daily[0].totals.total_tokens, 30);
        assert_eq!(report.by_model[0].totals.total_tokens, 30);
        assert_eq!(report.daily_by_model["2026-12-24"]["model"].total_tokens, 30);
        assert_ne!(report.sessions[0].session_id, report.sessions[1].session_id);
    }

    #[test]
    fn workbuddy_totals_keep_cached_input_out_of_non_cached_input() {
        let totals = wb_totals(&serde_json::json!({"input":100,"uncachedInput":60,"output":20,"cacheRead":40,"cacheWrite":5,"total":125}));
        assert_eq!(totals.input_tokens, 60);
        assert_eq!(totals.cache_read_tokens, 40);
        assert_eq!(totals.total_tokens, 125);
    }

    fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn push_varint_field(field: u32, val: u64, out: &mut Vec<u8>) {
        encode_varint(((field as u64) << 3) | 0, out);
        encode_varint(val, out);
    }

    fn push_bytes_field(field: u32, data: &[u8], out: &mut Vec<u8>) {
        encode_varint(((field as u64) << 3) | 2, out);
        encode_varint(data.len() as u64, out);
        out.extend_from_slice(data);
    }

    #[test]
    fn antigravity_usage_proto_strictly_separates_thinking_and_output_without_double_counting() {
        // Case 1: explicit f10 (response output) + f9 (thinking) + f3 (combined = f9 + f10)
        let mut buf = Vec::new();
        push_varint_field(1, 1026, &mut buf); // claude-opus-4-6-thinking
        push_varint_field(2, 1000, &mut buf); // input
        push_varint_field(3, 700, &mut buf); // raw_combined_output
        push_varint_field(4, 200, &mut buf); // cache_write
        push_varint_field(5, 500, &mut buf); // cache_read
        push_bytes_field(7, b"msg-1", &mut buf);
        push_varint_field(9, 450, &mut buf); // thinking
        push_varint_field(10, 250, &mut buf); // response_output

        let parsed = parse_ag_usage_proto(&buf).expect("valid usage proto");
        assert_eq!(parsed.input_tokens, 1000);
        assert_eq!(parsed.thinking_tokens, 450);
        assert_eq!(parsed.output_tokens, 250);
        assert_eq!(parsed.cache_read_tokens, 500);
        assert_eq!(parsed.cache_write_tokens, 200);
        assert_eq!(parsed.total_tokens, 1000 + 250 + 450 + 500 + 200);

        // Case 2: no explicit f10 -> output_tokens = f3 - f9
        let mut buf2 = Vec::new();
        push_varint_field(2, 800, &mut buf2);
        push_varint_field(3, 600, &mut buf2);
        push_varint_field(9, 420, &mut buf2);
        let parsed2 = parse_ag_usage_proto(&buf2).expect("valid usage proto");
        assert_eq!(parsed2.thinking_tokens, 420);
        assert_eq!(parsed2.output_tokens, 180);
        assert_eq!(parsed2.total_tokens, 800 + 420 + 180);
    }

    #[test]
    fn codex_local_jsonl_scanner_deduplicates_and_separates_cached_and_reasoning() {
        let dir = std::env::temp_dir().join(format!(
            "agent-switcher-codex-usage-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let sess_dir = dir.join("sessions").join("2026");
        fs::create_dir_all(&sess_dir).unwrap();
        let file_path = sess_dir.join("rollout-1.jsonl");
        let now_iso = Utc::now().to_rfc3339();
        let content = format!(
            concat!(
                "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"sess-abc\",\"cwd\":\"/proj/demo\"}}}}\n",
                "{{\"type\":\"turn_context\",\"payload\":{{\"model\":\"gpt-5.4\"}}}}\n",
                "{{\"type\":\"event_msg\",\"timestamp\":\"{ts}\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"last_token_usage\":{{\"input_tokens\":1000,\"cached_input_tokens\":600,\"output_tokens\":300,\"reasoning_output_tokens\":120,\"total_tokens\":1300}},\"total_token_usage\":{{\"input_tokens\":1000,\"cached_input_tokens\":600,\"output_tokens\":300,\"reasoning_output_tokens\":120,\"total_tokens\":1300}}}}}}}}\n",
                "{{\"type\":\"event_msg\",\"timestamp\":\"{ts}\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"last_token_usage\":{{\"input_tokens\":1000,\"cached_input_tokens\":600,\"output_tokens\":300,\"reasoning_output_tokens\":120,\"total_tokens\":1300}},\"total_token_usage\":{{\"input_tokens\":1000,\"cached_input_tokens\":600,\"output_tokens\":300,\"reasoning_output_tokens\":120,\"total_tokens\":1300}}}}}}}}\n"
            ),
            ts = now_iso
        );
        fs::write(&file_path, content).unwrap();

        let report = scan_codex_local_usage_in(&dir, "30d");
        let _ = fs::remove_dir_all(&dir);

        assert!(report.available);
        assert_eq!(report.session_count, 1);
        assert_eq!(report.turn_count, 1); // duplicate snapshot skipped!
        assert_eq!(report.totals.input_tokens, 400); // 1000 - 600 cached
        assert_eq!(report.totals.cache_read_tokens, 600);
        assert_eq!(report.totals.output_tokens, 180); // 300 - 120 reasoning
        assert_eq!(report.totals.thinking_tokens, 120);
        assert_eq!(report.totals.total_tokens, 1300);
        assert_eq!(report.by_model[0].model, "gpt-5.4");
        let day_models = report.daily_by_model.values().next().unwrap();
        assert_eq!(day_models.get("gpt-5.4").unwrap().total_tokens, 1300);
    }
}
