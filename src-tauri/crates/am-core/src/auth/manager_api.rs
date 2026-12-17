//! Use the installed Antigravity Tools API. Never import its Google client secret.
use anyhow::{anyhow, ensure, Context, Result};
use serde_json::{json, Value};
use std::time::Duration;
use crate::{Account, storage::StorageManager};

#[cfg(windows)]
fn verified_listener(port: u16) -> bool {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER, MIB_TCPROW_OWNER_PID,
    };
    let mut bytes = 0;
    // IPv4 listener table: one DWORD count followed by DWORD-aligned rows.
    let query = |buf: *mut std::ffi::c_void, len: &mut u32| unsafe {
        GetExtendedTcpTable(buf, len, 0, 2, TCP_TABLE_OWNER_PID_LISTENER, 0)
    };
    if query(std::ptr::null_mut(), &mut bytes) != 122 || bytes < 4 { return false; }
    let mut data = vec![0u32; (bytes as usize).div_ceil(4)];
    if query(data.as_mut_ptr().cast(), &mut bytes) != 0 { return false; }
    let count = data[0] as usize;
    if count > (data.len() - 1) * 4 / size_of::<MIB_TCPROW_OWNER_PID>() { return false; }
    // The buffer length and alignment above cover all rows.
    let rows = unsafe { std::slice::from_raw_parts(data[1..].as_ptr().cast::<MIB_TCPROW_OWNER_PID>(), count) };
    let Some(row) = rows.iter().find(|r| r.dwLocalAddr.to_ne_bytes() == [127,0,0,1]
        && u16::from_be(r.dwLocalPort as u16) == port) else { return false; };
    let pid = sysinfo::Pid::from_u32(row.dwOwningPid);
    let mut sys = sysinfo::System::new();
    sys.refresh_processes_specifics(sysinfo::ProcessesToUpdate::Some(&[pid]),
        sysinfo::ProcessRefreshKind::new().with_exe(sysinfo::UpdateKind::Always));
    let Some(exe) = sys.process(pid).and_then(|p| p.exe()) else { return false; };
    [dirs::data_local_dir(), std::env::var_os("ProgramFiles").map(Into::into)]
        .into_iter().flatten().any(|dir| {
            let expected = dir.join("Antigravity Tools").join("antigravity-tools.exe");
            expected.to_string_lossy().eq_ignore_ascii_case(&exe.to_string_lossy())
        })
}

#[cfg(not(windows))]
fn verified_listener(_: u16) -> bool { false }

pub struct ManagerApi {
    port: u16,
    key: String,
    client: reqwest::Client,
    #[cfg(test)]
    fixture: bool,
}

impl ManagerApi {
    pub fn connect() -> Result<Self> {
        let path = dirs::home_dir().context("找不到用户目录")?.join(".antigravity_tools/gui_config.json");
        let cfg: Value = serde_json::from_slice(&std::fs::read(path).context("请先启动本机 Antigravity Tools，或配置自定义 OAuth 客户端")?)
            .context("Antigravity Tools 配置不可读")?;
        let proxy = &cfg["proxy"];
        let port = u16::try_from(proxy["port"].as_u64().unwrap_or(8045))?;
        ensure!(verified_listener(port), "请启动本机 Antigravity Tools 并使用仅本机监听，或配置自定义 OAuth 客户端");
        let key = proxy["api_key"].as_str().filter(|v| !v.trim().is_empty()).context("本机 Antigravity Tools 管理接口不可用")?.to_owned();
        let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3)).build()?;
        Ok(Self { port, key, client, #[cfg(test)] fixture: false })
    }

    async fn call(&self, path: &str, body: Option<Value>, timeout: u64) -> Result<Value> {
        #[cfg(test)]
        let fixture = self.fixture;
        #[cfg(not(test))]
        let fixture = false;
        ensure!(fixture || verified_listener(self.port), "本机 Antigravity Tools 未运行");
        let url = format!("http://127.0.0.1:{}/api/accounts/{path}", self.port);
        let request = match body {
            Some(v) => self.client.post(url).json(&v),
            None => self.client.get(url),
        };
        let response = request.bearer_auth(&self.key).timeout(Duration::from_secs(timeout))
            .send().await.map_err(|_| anyhow!("本机 Antigravity Tools 未响应，请稍后重试"))?;
        let status = response.status();
        let data = response.json::<Value>().await.unwrap_or_default();
        if !status.is_success() {
            let msg = data["error"].as_str().unwrap_or_default().to_ascii_lowercase();
            if path.ends_with("/quota") && msg.contains("invalid_grant") {
                anyhow::bail!("授权失效（invalid_grant），请重新登录此账号");
            }
            if status.as_u16() == 401 || status.as_u16() == 403 {
                anyhow::bail!("Antigravity Tools 拒绝了本机 API 请求，请检查管理接口设置");
            }
            anyhow::bail!("Antigravity Tools 未完成操作（HTTP {}），请检查授权窗口或网络", status.as_u16());
        }
        Ok(data)
    }

    pub async fn refresh(&self, storage: &StorageManager, account: &Account) -> Result<Account> {
        ensure!(uuid::Uuid::parse_str(&account.id).is_ok(), "账号 ID 格式不兼容");
        self.call(&format!("{}/quota", account.id), None, 45).await?;
        let updated = storage.get_account(&account.id)?.context("原账号已移除")?;
        ensure!(updated.email.eq_ignore_ascii_case(&account.email) && updated.id == account.id, "账号信息已变化，请刷新列表");
        ensure!(updated.token.usable_at(chrono::Utc::now().timestamp()), "Antigravity Tools 尚未更新令牌，请稍后重试");
        Ok(updated)
    }

    pub async fn login<F: FnOnce(&str)>(&self, storage: &StorageManager, expected: Option<&Account>, gcp: Option<bool>, open: F) -> Result<Account> {
        let mut body = json!({});
        if let Some(gcp) = gcp {
            body["oauthClientKey"] = json!(if gcp { "antigravity_gcp" } else { "antigravity_enterprise" });
        }
        let reply = self.call("oauth/prepare", Some(body), 12).await?;
        let link = reply["url"].as_str().context("本机未返回 Google 授权地址")?;
        ensure!(valid_google_url(link), "已拒绝非 Google 授权地址");
        open(link);
        let result = self.call("oauth/complete", Some(json!({})), 120).await?;
        let id = result["id"].as_str().context("未收到已授权账号")?;
        let saved = storage.get_account(id)?.context("未找到授权记录")?;
        ensure!(saved.id == id && result["email"].as_str().is_some_and(|e| saved.email.eq_ignore_ascii_case(e)), "授权结果与本机账号不一致");
        if let Some(original) = expected {
            ensure!(original.id == saved.id && original.email.eq_ignore_ascii_case(&saved.email),
                "登录的 Google 账号与目标账号不一致，未替换目标账号。请检查 Antigravity Tools 中的账号列表");
        }
        Ok(saved)
    }
}

fn valid_google_url(link: &str) -> bool {
    url::Url::parse(link).is_ok_and(|u| u.scheme() == "https" && u.host_str() == Some("accounts.google.com")
        && u.port().is_none() && u.username().is_empty() && u.password().is_none()
        && u.path().starts_with("/o/oauth2/") && u.query_pairs().any(|(k,v)| k == "state" && !v.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_google_consent_links() {
        assert!(valid_google_url("https://accounts.google.com/o/oauth2/v2/auth?state=abc"));
        assert!(!valid_google_url("https://accounts.google.com.evil.test/o/oauth2/v2/auth?state=x"));
        assert!(!valid_google_url("https://accounts.google.com/o/oauth2/v2/auth"));
    }

    #[tokio::test]
    async fn renews_only_requested_account_and_distinguishes_revocation() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let id = uuid::Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("am-test-{id}"));
        let storage = StorageManager::with_dir(dir.clone()).unwrap();
        let mut account: Account = serde_json::from_value(json!({
            "id":id,"email":"sample@example.org","token":{"access_token":"old","refresh_token":"fixture","expiry_timestamp":1}
        })).unwrap();
        storage.save_account(&account).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = ManagerApi { port:listener.local_addr().unwrap().port(),key:"fixture".into(),
            client:reqwest::Client::builder().no_proxy().build().unwrap(),fixture:true };
        let mut fresh = account.clone();
        fresh.token.access_token = "new".into();
        fresh.token.expiry_timestamp = Some(chrono::Utc::now().timestamp() + 3600);
        let other = StorageManager::with_dir(dir.clone()).unwrap();
        let server = tokio::spawn(async move {
            for status in [200, 500, 503] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                assert!(String::from_utf8_lossy(&buf[..n]).starts_with(&format!("GET /api/accounts/{id}/quota ")));
                if status == 200 { other.save_account(&fresh).unwrap(); }
                let body = if status == 500 { r#"{"error":"invalid_grant"}"# } else { "{}" };
                let reply = format!("HTTP/1.1 {status} Result\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len());
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        account = api.refresh(&storage, &account).await.unwrap();
        assert_eq!(account.token.access_token, "new");
        assert!(api.refresh(&storage, &account).await.unwrap_err().to_string().contains("重新登录"));
        assert!(!api.refresh(&storage, &account).await.unwrap_err().to_string().contains("重新登录"));
        server.await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires the installed Windows companion"]
    async fn check_local_client_registry() {
        let api = ManagerApi::connect().unwrap();
        let data = api.call("oauth/clients", None, 5).await.unwrap();
        assert!(data["clients"].as_array().unwrap().len() >= 2);
        let storage = StorageManager::new().unwrap();
        let accounts = storage.list_full_accounts().unwrap();
        let now = chrono::Utc::now().timestamp();
        let mut count = 0;
        for mut account in accounts {
            if account.token.usable_at(now + 600) {
                let result = crate::CoreDaemonService::ensure_valid_token(
                    &mut account, &storage, &super::super::OAuthClient::new()).await;
                assert!(matches!(result, Ok(false)));
                // Only expire the in-memory copy. The original must win without any network call.
                account.token.access_token.clear();
                account.token.expiry_timestamp = Some(now - 1);
                let reused = crate::CoreDaemonService::ensure_valid_token(
                    &mut account, &storage, &super::super::OAuthClient::new()).await;
                assert!(matches!(reused, Ok(false)) && account.token.usable_at(now));
                count += 1;
            }
        }
        println!("Reused {} valid accounts", count);
        assert!(count > 0);
    }
}
