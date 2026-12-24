use std::fs;
use std::net::UdpSocket;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::Context;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Runtime as TauriRuntime};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};
use tokio::runtime::Runtime;

use crate::commands::{
    add_account_from_auth_json_text, add_account_from_file, cancel_login, check_codex_processes,
    complete_login, delete_account, export_accounts_full_encrypted_bytes,
    export_accounts_slim_text, fetch_usage, get_account_usage_stats, get_active_account_info,
    get_masked_account_ids, import_accounts_full_encrypted_bytes, import_accounts_slim_text,
    kill_codex_processes, list_accounts, refresh_account_metadata, refresh_all_accounts_usage,
    rename_account, set_masked_account_ids, start_login, switch_account, warmup_account,
    warmup_all_accounts,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountIdArgs {
    #[serde(alias = "account_id")]
    account_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameAccountArgs {
    #[serde(alias = "account_id")]
    account_id: String,
    #[serde(alias = "new_name")]
    new_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginArgs {
    #[serde(alias = "account_name")]
    account_name: String,
}

#[derive(Debug, Deserialize)]
struct ImportSlimArgs {
    payload: String,
}

#[derive(Debug, Deserialize)]
struct MaskedIdsArgs {
    ids: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloseCodexArgs {
    reopen_desktop: Option<bool>,
    force_close: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct UploadAuthJsonArgs {
    name: String,
    contents: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadEncryptedArgs {
    #[serde(alias = "contents_base64")]
    contents_base64: String,
}

#[derive(Debug, Deserialize)]
struct FileImportArgs {
    path: String,
    name: String,
}

pub fn run_lan_server(host: &str, port: u16) -> anyhow::Result<()> {
    let address = format!("{host}:{port}");
    let server = Server::http(&address)
        .map_err(|err| anyhow::anyhow!("Failed to bind HTTP server on {address}: {err}"))?;
    let runtime = Runtime::new().context("Failed to start async runtime")?;
    let dist_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dist");

    println!("Agent Switcher web server listening on http://{address}");
    println!("Serving static files from {}", dist_dir.display());

    for request in server.incoming_requests() {
        if let Err(error) = handle_request(request, &runtime, &dist_dir) {
            eprintln!("[web] request failed: {error:#}");
        }
    }

    Ok(())
}

fn handle_request(mut request: Request, runtime: &Runtime, dist_dir: &Path) -> anyhow::Result<()> {
    let method = request.method().clone();
    let url = request.url().to_string();

    if method == Method::Get && url == "/api/health" {
        respond_json(request, StatusCode(200), &json!({ "ok": true }))?;
        return Ok(());
    }

    if method == Method::Post && url.starts_with("/api/invoke/") {
        let command = url.trim_start_matches("/api/invoke/");
        let payload = parse_request_json(&mut request)?;
        let result = runtime.block_on(invoke_web_command(command, payload));
        match result {
            Ok(value) => respond_json(request, StatusCode(200), &value)?,
            Err(error) => respond_json(request, StatusCode(400), &json!({ "error": error }))?,
        }
        return Ok(());
    }

    if method == Method::Get {
        serve_static(request, dist_dir, &url)?;
        return Ok(());
    }

    respond_text(
        request,
        StatusCode(405),
        "Method Not Allowed",
        "text/plain; charset=utf-8",
    )?;
    Ok(())
}

async fn invoke_web_command(command: &str, payload: Value) -> Result<Value, String> {
    match command {
        "list_accounts" => to_json(list_accounts().await?),
        "get_active_account_info" => to_json(get_active_account_info().await?),
        "add_account_from_file" => {
            let args: FileImportArgs = parse_args(payload)?;
            to_json(add_account_from_file(args.path, args.name).await?)
        }
        "add_account_from_auth_json_text" => {
            let args: UploadAuthJsonArgs = parse_args(payload)?;
            to_json(add_account_from_auth_json_text(args.name, args.contents).await?)
        }
        "get_usage" => {
            let args: AccountIdArgs = parse_args(payload)?;
            to_json(fetch_usage(&args.account_id).await?)
        }
        "get_account_usage_stats" => {
            let args: AccountIdArgs = parse_args(payload)?;
            to_json(get_account_usage_stats(args.account_id).await?)
        }
        "refresh_account_metadata" => {
            let args: AccountIdArgs = parse_args(payload)?;
            to_json(refresh_account_metadata(args.account_id).await?)
        }
        "refresh_all_accounts_usage" => to_json(refresh_all_accounts_usage().await?),
        "warmup_account" => {
            let args: AccountIdArgs = parse_args(payload)?;
            to_json(warmup_account(args.account_id).await?)
        }
        "warmup_all_accounts" => to_json(warmup_all_accounts().await?),
        "switch_account" => {
            let args: AccountIdArgs = parse_args(payload)?;
            to_json(switch_account(args.account_id).await?)
        }
        "delete_account" => {
            let args: AccountIdArgs = parse_args(payload)?;
            to_json(delete_account(args.account_id).await?)
        }
        "rename_account" => {
            let args: RenameAccountArgs = parse_args(payload)?;
            to_json(rename_account(args.account_id, args.new_name).await?)
        }
        "start_login" => {
            let args: LoginArgs = parse_args(payload)?;
            to_json(start_login(args.account_name).await?)
        }
        "complete_login" => to_json(complete_login().await?),
        "cancel_login" => to_json(cancel_login().await?),
        "export_accounts_slim_text" => to_json(export_accounts_slim_text().await?),
        "import_accounts_slim_text" => {
            let args: ImportSlimArgs = parse_args(payload)?;
            to_json(import_accounts_slim_text(args.payload).await?)
        }
        "export_accounts_full_encrypted_bytes" => {
            let encoded = STANDARD.encode(export_accounts_full_encrypted_bytes().await?);
            to_json(encoded)
        }
        "import_accounts_full_encrypted_bytes" => {
            let args: UploadEncryptedArgs = parse_args(payload)?;
            let bytes = STANDARD
                .decode(args.contents_base64)
                .map_err(|error| format!("Failed to decode uploaded backup: {error}"))?;
            to_json(import_accounts_full_encrypted_bytes(bytes).await?)
        }
        "get_masked_account_ids" => to_json(get_masked_account_ids().await?),
        "set_masked_account_ids" => {
            let args: MaskedIdsArgs = parse_args(payload)?;
            to_json(set_masked_account_ids(args.ids).await?)
        }
        "check_codex_processes" => to_json(check_codex_processes().await?),
        "kill_codex_processes" => {
            let args: CloseCodexArgs = parse_args(payload)?;
            to_json(kill_codex_processes(args.reopen_desktop, args.force_close).await?)
        }
        _ => Err(format!("Unsupported web command: {command}")),
    }
}

fn parse_request_json(request: &mut Request) -> anyhow::Result<Value> {
    let mut body = String::new();
    request
        .as_reader()
        .read_to_string(&mut body)
        .context("Failed to read request body")?;

    if body.trim().is_empty() {
        return Ok(json!({}));
    }

    serde_json::from_str(&body).context("Failed to parse request JSON")
}

fn parse_args<T>(value: Value) -> Result<T, String>
where
    T: DeserializeOwned,
{
    serde_json::from_value(value).map_err(|error| format!("Invalid command payload: {error}"))
}

fn to_json<T>(value: T) -> Result<Value, String>
where
    T: serde::Serialize,
{
    serde_json::to_value(value).map_err(|error| format!("Failed to serialize response: {error}"))
}

fn serve_static(request: Request, dist_dir: &Path, url: &str) -> anyhow::Result<()> {
    let requested = if url == "/" {
        PathBuf::from("index.html")
    } else {
        sanitize_path(url)?
    };
    let candidate = dist_dir.join(&requested);

    if candidate.is_file() {
        return serve_file(request, candidate);
    }

    if requested.extension().is_some() {
        respond_text(
            request,
            StatusCode(404),
            "Not Found",
            "text/plain; charset=utf-8",
        )?;
        return Ok(());
    }

    serve_file(request, dist_dir.join("index.html"))
}

fn sanitize_path(url: &str) -> anyhow::Result<PathBuf> {
    let path = url.split('?').next().unwrap_or("/");
    let raw = path.trim_start_matches('/');
    let candidate = Path::new(raw);

    for component in candidate.components() {
        match component {
            Component::Normal(_) => {}
            _ => anyhow::bail!("Invalid request path"),
        }
    }

    Ok(candidate.to_path_buf())
}

fn serve_file(request: Request, path: PathBuf) -> anyhow::Result<()> {
    let data = fs::read(&path).with_context(|| format!("Failed to read {}", path.display()))?;
    let mime = mime_type_for_path(&path);
    let response = Response::from_data(data)
        .with_header(header("Content-Type", mime)?)
        .with_header(header("Cache-Control", "no-cache")?);
    request.respond(response)?;
    Ok(())
}

fn respond_json(request: Request, status: StatusCode, payload: &Value) -> anyhow::Result<()> {
    let response = Response::from_string(serde_json::to_string(payload)?)
        .with_status_code(status)
        .with_header(header("Content-Type", "application/json; charset=utf-8")?);
    request.respond(response)?;
    Ok(())
}

fn respond_text(
    request: Request,
    status: StatusCode,
    body: &str,
    content_type: &str,
) -> anyhow::Result<()> {
    let response = Response::from_string(body.to_string())
        .with_status_code(status)
        .with_header(header("Content-Type", content_type)?);
    request.respond(response)?;
    Ok(())
}

fn header(name: &str, value: &str) -> anyhow::Result<Header> {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).map_err(|_| {
        anyhow::anyhow!("Failed to create header {name}: invalid header value `{value}`")
    })
}

fn mime_type_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "css" => "text/css; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "ico" => "image/x-icon",
        "jpeg" | "jpg" => "image/jpeg",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

// ============================================================================
// Toggleable Embedded Desktop Web UI Server (serves embedded dist + full API)
// ============================================================================

pub const DEFAULT_WEB_PORT: u16 = 14280;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebServerStatus {
    pub running: bool,
    pub port: u16,
    pub local_url: String,
    pub lan_urls: Vec<String>,
}

struct RunningWebServer {
    port: u16,
    stop: Arc<AtomicBool>,
    server: Arc<Server>,
}

static EMBEDDED_WEB_SERVER: OnceLock<Mutex<Option<RunningWebServer>>> = OnceLock::new();

fn embedded_slot() -> &'static Mutex<Option<RunningWebServer>> {
    EMBEDDED_WEB_SERVER.get_or_init(|| Mutex::new(None))
}

fn detect_lan_ipv4s() -> Vec<String> {
    let mut found = Vec::new();
    for probe in ["8.8.8.8:80", "192.168.1.1:80", "10.0.0.1:80", "172.16.0.1:80"] {
        if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(probe).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    let ip = addr.ip();
                    if ip.is_ipv4() && !ip.is_loopback() {
                        let s = ip.to_string();
                        if !found.contains(&s) {
                            found.push(s);
                        }
                    }
                }
            }
        }
    }
    found
}

fn build_web_status(running: bool, port: u16) -> WebServerStatus {
    let lan_urls = detect_lan_ipv4s()
        .into_iter()
        .map(|ip| format!("http://{ip}:{port}"))
        .collect();
    WebServerStatus {
        running,
        port,
        local_url: format!("http://127.0.0.1:{port}"),
        lan_urls,
    }
}

fn serve_embedded_asset<R: TauriRuntime>(
    app: &AppHandle<R>,
    request: Request,
    dist_dir: &Path,
    url: &str,
) -> anyhow::Result<()> {
    let clean_path = url.split('?').next().unwrap_or("/");
    let rel = clean_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };

    // Prevent path traversal
    let sanitized = sanitize_path(&format!("/{rel}"))?;
    let rel_str = sanitized.to_string_lossy().replace('\\', "/");

    let resolver = app.asset_resolver();
    if let Some(asset) = resolver.get(rel_str.clone()) {
        let mime = mime_type_for_path(&sanitized);
        let response = Response::from_data(asset.bytes)
            .with_header(header("Content-Type", mime)?)
            .with_header(header("Cache-Control", "no-cache")?);
        request.respond(response)?;
        return Ok(());
    }

    if sanitized.extension().is_none() {
        if let Some(asset) = resolver.get("index.html".to_string()) {
            let response = Response::from_data(asset.bytes)
                .with_header(header("Content-Type", "text/html; charset=utf-8")?)
                .with_header(header("Cache-Control", "no-cache")?);
            request.respond(response)?;
            return Ok(());
        }
    }

    // Fallback to disk dist/ during dev mode
    if dist_dir.is_dir() {
        return serve_static(request, dist_dir, url);
    }

    respond_text(request, StatusCode(404), "Not Found", "text/plain; charset=utf-8")
}

async fn invoke_embedded_web_command<R: TauriRuntime>(
    app: &AppHandle<R>,
    state: &Arc<crate::state::UnifiedAppState>,
    command: &str,
    payload: Value,
) -> Result<Value, String> {
    use crate::providers::ProviderKind;

    match command {
        "get_synced_state" => to_json(state.build_synced_payload().await),
        "list_unified_accounts" => {
            let p: ProviderKind = parse_args(payload.get("provider").cloned().unwrap_or(Value::Null))?;
            to_json(state.provider(p).list_accounts().await.map_err(|e| e.to_string())?)
        }
        "switch_unified_account" => {
            let p: ProviderKind = parse_args(payload.get("provider").cloned().unwrap_or(Value::Null))?;
            let target_id = payload
                .get("targetId")
                .or_else(|| payload.get("target_id"))
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing targetId".to_string())?;
            let force = payload.get("force").and_then(Value::as_bool).unwrap_or(false);
            let receipt = state
                .provider(p)
                .backup_and_switch(target_id, force)
                .await
                .map_err(|e| e.to_string())?;
            state.record_switch(p, target_id).await;
            state.emit_state_synced(app).await;
            to_json(receipt)
        }
        "refresh_provider_quotas" => {
            let p: ProviderKind = parse_args(payload.get("provider").cloned().unwrap_or(Value::Null))?;
            let list = state.provider(p).list_accounts().await.map_err(|e| e.to_string())?;
            for acc in &list {
                let _ = state.provider(p).fetch_quota(&acc.id).await;
            }
            state.emit_state_synced(app).await;
            to_json(state.provider(p).list_accounts().await.map_err(|e| e.to_string())?)
        }
        "get_antigravity_target" => to_json(state.antigravity_target()),
        "set_antigravity_target" => {
            let target = parse_args(payload.get("target").cloned().unwrap_or(Value::Null))?;
            let updated = state
                .set_antigravity_target(target)
                .await
                .map_err(|e| e.to_string())?;
            state.emit_state_synced(app).await;
            to_json(updated)
        }
        "get_auto_switch_config" => {
            let p: ProviderKind = parse_args(payload.get("provider").cloned().unwrap_or(Value::Null))?;
            to_json(state.config(p).await)
        }
        "set_auto_switch_config" => {
            let p: ProviderKind = parse_args(payload.get("provider").cloned().unwrap_or(Value::Null))?;
            let cfg = parse_args(payload.get("config").cloned().unwrap_or(Value::Null))?;
            let saved = state.set_config(p, cfg).await.map_err(|e| e.to_string())?;
            state.emit_state_synced(app).await;
            to_json(saved)
        }
        "get_subscription_expiries" => to_json(crate::subscription_expiry::load_all_subscription_expiries()),
        "set_subscription_expiry" => {
            let provider = payload
                .get("provider")
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing provider".to_string())?;
            let account_id = payload
                .get("accountId")
                .and_then(Value::as_str)
                .ok_or_else(|| "Missing accountId".to_string())?;
            let expires_at = payload
                .get("expiresAt")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let updated = crate::subscription_expiry::set_custom_subscription_expiry(
                provider,
                account_id,
                expires_at,
            )
            .map_err(|e| e.to_string())?;
            state.emit_state_synced(app).await;
            to_json(updated)
        }
        "get_antigravity_local_token_usage" => {
            let preset = payload.get("preset").and_then(Value::as_str).map(ToString::to_string);
            to_json(crate::local_token_usage::get_antigravity_local_token_usage(preset).await?)
        }
        "get_codex_local_token_usage" => {
            let preset = payload.get("preset").and_then(Value::as_str).map(ToString::to_string);
            to_json(crate::local_token_usage::get_codex_local_token_usage(preset).await?)
        }
        "get_workbuddy_local_token_usage" => {
            let preset = payload.get("preset").and_then(Value::as_str).map(ToString::to_string);
            let source = payload.get("source").and_then(Value::as_str).unwrap_or("workbuddy").to_string();
            to_json(crate::local_token_usage::get_workbuddy_local_token_usage(preset, source).await?)
        }
        // WorkBuddy
        "wb_get_snapshot" => crate::commands::workbuddy::wb_get_snapshot().await,
        "wb_get_auto_rotate_config" => {
            to_json(wb_switch_core::modules::config::load_auto_rotate_config())
        }
        "wb_get_auto_tasks_config" => to_json(crate::workbuddy_tasks::load_auto_tasks_config()),
        "wb_get_rotate_logs" => to_json(crate::commands::workbuddy::wb_get_rotate_logs()),
        // Copilot
        "copilot_list_accounts" => to_json(crate::copilot::list_copilot_views()),
        "copilot_oauth_start" => to_json(crate::copilot::copilot_oauth_start().await?),
        "copilot_oauth_poll" => {
            let code = payload.get("deviceCode").and_then(Value::as_str).unwrap_or("").to_string();
            to_json(crate::copilot::copilot_oauth_poll(app.clone(), code).await?)
        }
        "copilot_import_local" => to_json(crate::copilot::copilot_import_local(app.clone()).await?),
        "copilot_import_token" => {
            let token = payload.get("token").and_then(Value::as_str).unwrap_or("").to_string();
            let label = payload.get("label").and_then(Value::as_str).map(ToString::to_string);
            to_json(crate::copilot::copilot_import_token(app.clone(), token, label).await?)
        }
        "copilot_refresh_quota" => {
            let id = payload.get("accountId").and_then(Value::as_str).unwrap_or("").to_string();
            let force = payload.get("force").and_then(Value::as_bool);
            to_json(crate::copilot::copilot_refresh_quota(app.clone(), id, force).await?)
        }
        "copilot_refresh_all" => {
            let force = payload.get("force").and_then(Value::as_bool);
            to_json(crate::copilot::copilot_refresh_all(app.clone(), force).await?)
        }
        "copilot_switch_account" => {
            let id = payload.get("accountId").and_then(Value::as_str).unwrap_or("").to_string();
            to_json(crate::copilot::copilot_switch_account(app.clone(), id).await?)
        }
        "copilot_delete_account" => {
            let id = payload.get("accountId").and_then(Value::as_str).unwrap_or("").to_string();
            crate::copilot::copilot_delete_account(app.clone(), id).await?;
            Ok(Value::Null)
        }
        // Cursor
        "cursor_list_accounts" => to_json(crate::cursor::list_cursor_views()),
        "cursor_import_local" => to_json(crate::cursor::cursor_import_local(app.clone()).await?),
        "cursor_import_token" => {
            let token = payload.get("token").and_then(Value::as_str).unwrap_or("").to_string();
            let rt = payload.get("refreshToken").and_then(Value::as_str).map(ToString::to_string);
            let email = payload.get("email").and_then(Value::as_str).map(ToString::to_string);
            let label = payload.get("label").and_then(Value::as_str).map(ToString::to_string);
            to_json(crate::cursor::cursor_import_token(app.clone(), token, rt, email, label).await?)
        }
        "cursor_refresh_quota" => {
            let id = payload.get("accountId").and_then(Value::as_str).unwrap_or("").to_string();
            let force = payload.get("force").and_then(Value::as_bool);
            to_json(crate::cursor::cursor_refresh_quota(app.clone(), id, force).await?)
        }
        "cursor_refresh_all" => {
            let force = payload.get("force").and_then(Value::as_bool);
            to_json(crate::cursor::cursor_refresh_all(app.clone(), force).await?)
        }
        "cursor_switch_account" => {
            let id = payload.get("accountId").and_then(Value::as_str).unwrap_or("").to_string();
            to_json(crate::cursor::cursor_switch_account(app.clone(), id).await?)
        }
        "cursor_delete_account" => {
            let id = payload.get("accountId").and_then(Value::as_str).unwrap_or("").to_string();
            crate::cursor::cursor_delete_account(app.clone(), id).await?;
            Ok(Value::Null)
        }
        // Sync & LAN remote control
        "get_sync_config" => to_json(crate::sync::load_sync_config()),
        "save_sync_config" => {
            let cfg = parse_args(payload.get("config").cloned().unwrap_or(Value::Null))?;
            to_json(crate::sync::save_sync_config(cfg).await?)
        }
        "sync_test_connection" => {
            let url = payload.get("serverUrl").and_then(Value::as_str).unwrap_or("").to_string();
            let tok = payload.get("authToken").and_then(Value::as_str).unwrap_or("").to_string();
            to_json(crate::sync::sync_test_connection(url, tok).await?)
        }
        "sync_now" => {
            let mode = payload.get("mode").and_then(Value::as_str).map(ToString::to_string);
            to_json(crate::sync::sync_now(app.clone(), mode).await?)
        }
        "sync_report_telemetry" => {
            to_json(crate::sync::report_all_telemetry(Some(state.as_ref())).await.map_err(|e| format!("{e:#}"))?)
        }
        "sync_get_ha_summary" => crate::sync::sync_get_ha_summary().await,
        "lan_get_devices" => crate::sync::lan_get_devices().await,
        "lan_send_command" => {
            let target_device_id = payload.get("targetDeviceId").and_then(Value::as_str).unwrap_or("").to_string();
            let action = payload.get("action").and_then(Value::as_str).unwrap_or("").to_string();
            let provider = payload.get("provider").and_then(Value::as_str).map(ToString::to_string);
            let account_id = payload.get("accountId").and_then(Value::as_str).map(ToString::to_string);
            let target = payload.get("target").and_then(Value::as_str).map(ToString::to_string);
            let force = payload.get("force").and_then(Value::as_bool);
            crate::sync::lan_send_command(target_device_id, action, provider, account_id, target, force).await
        }
        "lan_set_remote_control" => {
            let allow = payload.get("allow").and_then(Value::as_bool).unwrap_or(true);
            to_json(crate::sync::lan_set_remote_control(allow).await?)
        }
        "web_server_status" => to_json(current_web_server_status()),
        _ => invoke_web_command(command, payload).await,
    }
}

pub fn current_web_server_status() -> WebServerStatus {
    let guard = embedded_slot().lock().unwrap_or_else(|p| p.into_inner());
    match guard.as_ref() {
        Some(running) => build_web_status(true, running.port),
        None => build_web_status(false, DEFAULT_WEB_PORT),
    }
}

#[tauri::command]
pub fn web_server_status() -> WebServerStatus {
    current_web_server_status()
}

#[tauri::command(rename_all = "camelCase")]
pub fn web_server_start<R: TauriRuntime>(
    app: AppHandle<R>,
    state: tauri::State<'_, Arc<crate::state::UnifiedAppState>>,
    port: Option<u16>,
) -> Result<WebServerStatus, String> {
    let mut guard = embedded_slot().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(existing) = guard.as_ref() {
        return Ok(build_web_status(true, existing.port));
    }

    let bind_port = port.unwrap_or(DEFAULT_WEB_PORT).max(1024);
    let address = format!("0.0.0.0:{bind_port}");
    let server = Arc::new(
        Server::http(&address)
            .map_err(|err| format!("启动网页端服务失败（端口 {bind_port} 可能被占用）: {err}"))?,
    );
    let stop = Arc::new(AtomicBool::new(false));
    let server_clone = server.clone();
    let stop_clone = stop.clone();
    let app_clone = app.clone();
    let state_clone = state.inner().clone();
    let dist_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("dist");

    std::thread::spawn(move || {
        while !stop_clone.load(Ordering::Relaxed) {
            let Ok(Some(mut request)) = server_clone.recv_timeout(std::time::Duration::from_millis(500)) else {
                continue;
            };
            if stop_clone.load(Ordering::Relaxed) {
                break;
            }
            let method = request.method().clone();
            let url = request.url().to_string();
            let res = if method == Method::Get && url == "/api/health" {
                respond_json(request, StatusCode(200), &json!({ "ok": true, "mode": "embedded-web" }))
            } else if method == Method::Post && url.starts_with("/api/invoke/") {
                let command = url.trim_start_matches("/api/invoke/").to_string();
                match parse_request_json(&mut request) {
                    Ok(payload) => {
                        let out = tauri::async_runtime::block_on(invoke_embedded_web_command(
                            &app_clone,
                            &state_clone,
                            &command,
                            payload,
                        ));
                        match out {
                            Ok(val) => respond_json(request, StatusCode(200), &val),
                            Err(err) => respond_json(request, StatusCode(400), &json!({ "error": err })),
                        }
                    }
                    Err(err) => respond_json(request, StatusCode(400), &json!({ "error": err.to_string() })),
                }
            } else if method == Method::Get {
                serve_embedded_asset(&app_clone, request, &dist_dir, &url)
            } else {
                respond_text(request, StatusCode(405), "Method Not Allowed", "text/plain; charset=utf-8")
            };
            if let Err(err) = res {
                eprintln!("[embedded-web] request error: {err:#}");
            }
        }
    });

    *guard = Some(RunningWebServer {
        port: bind_port,
        stop,
        server,
    });
    Ok(build_web_status(true, bind_port))
}

#[tauri::command]
pub fn web_server_stop() -> Result<WebServerStatus, String> {
    let mut guard = embedded_slot().lock().unwrap_or_else(|p| p.into_inner());
    let port = if let Some(running) = guard.take() {
        running.stop.store(true, Ordering::Relaxed);
        running.server.unblock();
        running.port
    } else {
        DEFAULT_WEB_PORT
    };
    Ok(build_web_status(false, port))
}
