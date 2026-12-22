#[cfg(windows)]
pub mod windows_store;

use crate::types::TokenInfo;
use anyhow::{anyhow, Result};
use serde::Deserialize;
use std::collections::HashMap;

/// 运行时环境变量名称（个人 / 标准 Antigravity OAuth 客户端）
pub const ENV_STANDARD_CLIENT_ID: &str = "ANTIGRAVITY_OAUTH_CLIENT_ID";
pub const ENV_STANDARD_CLIENT_SECRET: &str = "ANTIGRAVITY_OAUTH_CLIENT_SECRET";

/// 运行时环境变量名称（企业 / GCP Vertex AI OAuth 客户端）
pub const ENV_GCP_CLIENT_ID: &str = "ANTIGRAVITY_GCP_OAUTH_CLIENT_ID";
pub const ENV_GCP_CLIENT_SECRET: &str = "ANTIGRAVITY_GCP_OAUTH_CLIENT_SECRET";

/// 本地可选配置文件：`~/.agent-switcher/antigravity-oauth.json`
#[derive(Debug, Default, Deserialize)]
struct LocalOAuthClientConfig {
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    client_secret: Option<String>,
    #[serde(default)]
    gcp_client_id: Option<String>,
    #[serde(default)]
    gcp_client_secret: Option<String>,
}

fn load_local_oauth_client_config() -> LocalOAuthClientConfig {
    let Some(home) = dirs::home_dir() else {
        return LocalOAuthClientConfig::default();
    };
    for dir_name in [".agent-switcher", ".antigravity_tools"] {
        let path = home.join(dir_name).join("antigravity-oauth.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(cfg) = serde_json::from_str::<LocalOAuthClientConfig>(&content) {
                return cfg;
            }
        }
    }
    LocalOAuthClientConfig::default()
}

fn read_non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub const BUILTIN_STANDARD_CLIENT_KEY: &str = "antigravity";
pub const BUILTIN_GCP_CLIENT_KEY: &str = "antigravity_gcp";

pub const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v2/userinfo";

pub const OAUTH_SCOPES: &[&str] = &[
    "openid",
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
    "https://www.googleapis.com/auth/aicode",
];

#[derive(Debug, Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    token_type: Option<String>,
    id_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct GoogleUserInfo {
    pub email: String,
    pub name: Option<String>,
}

pub struct OAuthClient {
    client: reqwest::Client,
}

impl OAuthClient {
    pub fn new() -> Self {
        Self {
            client: crate::runtime::shared_http_client().clone(),
        }
    }

    /// 从用户粘贴的完整回调 URL 或裸授权码中提取并解码 code 参数
    pub fn extract_code_from_input(input: &str) -> String {
        let trimmed = input.trim();
        if trimmed.contains("code=") {
            trimmed
                .split("code=")
                .nth(1)
                .and_then(|s| s.split('&').next())
                .and_then(|s| s.split('#').next())
                .and_then(|c| urlencoding::decode(c).ok().map(|cow| cow.into_owned()))
                .unwrap_or_else(|| trimmed.to_string())
        } else {
            trimmed.to_string()
        }
    }

    pub fn client_key(client_key: Option<&str>) -> &'static str {
        let key = client_key.unwrap_or_default().trim().to_ascii_lowercase();
        if key == "enterprise" || key.contains("gcp") || key.contains("vertex") {
            BUILTIN_GCP_CLIENT_KEY
        } else {
            BUILTIN_STANDARD_CLIENT_KEY
        }
    }

    pub fn credentials(client_key: Option<&str>) -> Result<(&'static str, String, String, bool)> {
        let key = Self::client_key(client_key);
        let gcp = key == BUILTIN_GCP_CLIENT_KEY;
        #[cfg(windows)]
        if let Some((id, secret)) = windows_store::load(key)
            .map_err(|e| anyhow!("Windows 凭据读取失败，请检查设置 → Antigravity OAuth（{e}）"))? {
            return validate_pair(key, id, secret, gcp);
        }
        let (_, id, secret, _) = Self::resolve_client_credentials(client_key);
        // Desktop client identifiers are distributed with the executable.
        // Never use a confidential web client or combine different sources.
        let desktop = if gcp {
            (option_env!("AS_PUBLIC_GCP_DESKTOP_ID"), option_env!("AS_PUBLIC_GCP_DESKTOP_SECRET"))
        } else {
            (option_env!("AS_PUBLIC_DESKTOP_ID"), option_env!("AS_PUBLIC_DESKTOP_SECRET"))
        };
        select_pair(key, id, secret, gcp, desktop)
    }

    // Legacy sources only. The ACP plugin serializes these values to disk.
    /// 解析 OAuth 客户端配置：(resolved_client_key, client_id, client_secret, is_gcp_tos)
    ///
    /// 优先从运行时环境变量读取，未设置时回退读取 `~/.agent-switcher/antigravity-oauth.json`。
    pub fn resolve_client_credentials(
        client_key: Option<&str>,
    ) -> (&'static str, String, String, bool) {
        let key = Self::client_key(client_key);
        let gcp = key == BUILTIN_GCP_CLIENT_KEY;
        let (id_var, secret_var) = if gcp {
            (ENV_GCP_CLIENT_ID, ENV_GCP_CLIENT_SECRET)
        } else {
            (ENV_STANDARD_CLIENT_ID, ENV_STANDARD_CLIENT_SECRET)
        };
        let (mut id, mut secret) = (read_non_empty_env(id_var), read_non_empty_env(secret_var));
        if id.is_none() && secret.is_none() {
            let cfg = load_local_oauth_client_config();
            (id, secret) = if gcp { (cfg.gcp_client_id, cfg.gcp_client_secret) }
                else { (cfg.client_id, cfg.client_secret) };
        }
        (key, id.unwrap_or_default(), secret.unwrap_or_default(), gcp)
    }

    /// 构造授权 URL (对齐 Google RFC 8252 规范)
    pub fn build_auth_url(redirect_uri: &str, state: &str) -> String {
        Self::build_auth_url_with_client(redirect_uri, state, None).0
    }

    /// 按指定客户端构造授权 URL，返回 `(auth_url, resolved_client_key)`
    pub fn build_auth_url_with_client(
        redirect_uri: &str,
        state: &str,
        client_key: Option<&str>,
    ) -> (String, String) {
        let (resolved_key, client_id, _, _) = Self::resolve_client_credentials(client_key);
        Self::authorization_url(redirect_uri, state, resolved_key, &client_id)
    }

    pub(crate) fn authorization_url(redirect_uri: &str, state: &str, resolved_key: &str, client_id: &str) -> (String, String) {
        let scopes = OAUTH_SCOPES.join(" ");
        let url = format!(
            "{}?client_id={}&redirect_uri={}&response_type=code&scope={}&state={}&access_type=offline&prompt=consent&include_granted_scopes=true",
            GOOGLE_AUTH_URL,
            urlencoding::encode(&client_id),
            urlencoding::encode(redirect_uri),
            urlencoding::encode(&scopes),
            urlencoding::encode(state)
        );
        (url, resolved_key.to_string())
    }

    /// 使用授权码 code 换取令牌组
    pub async fn exchange_code(&self, code: &str, redirect_uri: &str) -> Result<TokenInfo> {
        self.exchange_code_with_client(code, redirect_uri, None)
            .await
    }

    /// 使用授权码 code 与指定客户端换取令牌组
    pub async fn exchange_code_with_client(
        &self,
        code: &str,
        redirect_uri: &str,
        client_key: Option<&str>,
    ) -> Result<TokenInfo> {
        self.exchange_authorization(code, redirect_uri, Self::credentials(client_key)?, None).await
    }

    pub(crate) async fn exchange_authorization(
        &self, code: &str, redirect_uri: &str,
        credentials: (&'static str, String, String, bool), verifier: Option<&str>,
    ) -> Result<TokenInfo> {
        let (resolved_key, client_id, client_secret, is_gcp_tos) = credentials;

        let mut params = HashMap::new();
        params.insert("client_id", client_id.as_str());
        params.insert("client_secret", client_secret.as_str());
        params.insert("code", code);
        if let Some(value) = verifier { params.insert("code_verifier", value); }
        params.insert("grant_type", "authorization_code");
        params.insert("redirect_uri", redirect_uri);

        let res = self
            .client
            .post(GOOGLE_TOKEN_URL)
            .form(&params)
            .send()
            .await?;

        let status = res.status();
        let body = res.text().await?;

        if !status.is_success() {
            return Err(oauth_failure(status, &body, false));
        }

        let token_resp: GoogleTokenResponse = serde_json::from_str(&body)?;
        let now = chrono::Utc::now().timestamp();
        let expires_in = token_resp.expires_in.unwrap_or(3600);

        Ok(TokenInfo {
            access_token: token_resp.access_token,
            refresh_token: token_resp
                .refresh_token
                .ok_or_else(|| anyhow!("授权失效：Google 未返回刷新令牌，请重新授权"))?,
            expires_in: Some(expires_in),
            token_type: token_resp.token_type,
            expiry_timestamp: Some(now + expires_in),
            project_id: None,
            id_token: token_resp.id_token,
            oauth_client_key: Some(resolved_key.to_string()),
            is_gcp_tos: Some(is_gcp_tos),
        })
    }

    async fn refresh_with_credentials(
        &self,
        refresh_token: &str,
        resolved_key: &str,
        client_id: &str,
        client_secret: &str,
        is_gcp_tos: bool,
    ) -> std::result::Result<TokenInfo, (reqwest::StatusCode, String)> {
        let mut params = HashMap::new();
        params.insert("client_id", client_id);
        params.insert("client_secret", client_secret);
        params.insert("refresh_token", refresh_token);
        params.insert("grant_type", "refresh_token");

        let res = self
            .client
            .post(GOOGLE_TOKEN_URL)
            .form(&params)
            .send()
            .await
            .map_err(|e| (reqwest::StatusCode::BAD_GATEWAY, e.to_string()))?;

        let status = res.status();
        let body = res
            .text()
            .await
            .map_err(|e| (reqwest::StatusCode::BAD_GATEWAY, e.to_string()))?;

        if !status.is_success() {
            return Err((status, body));
        }

        let token_resp: GoogleTokenResponse =
            serde_json::from_str(&body).map_err(|e| (status, e.to_string()))?;
        let now = chrono::Utc::now().timestamp();
        let expires_in = token_resp.expires_in.unwrap_or(3600);

        Ok(TokenInfo {
            access_token: token_resp.access_token,
            refresh_token: token_resp
                .refresh_token
                .unwrap_or_else(|| refresh_token.to_string()),
            expires_in: Some(expires_in),
            token_type: token_resp.token_type,
            expiry_timestamp: Some(now + expires_in),
            project_id: None,
            id_token: token_resp.id_token,
            oauth_client_key: Some(resolved_key.to_string()),
            is_gcp_tos: Some(is_gcp_tos),
        })
    }

    /// 刷新 Access Token
    pub async fn refresh_access_token(&self, refresh_token: &str) -> Result<TokenInfo> {
        self.refresh_access_token_with_client(refresh_token, None)
            .await
    }

    /// 按指定客户端刷新 Access Token；若客户端不匹配则自动回退尝试另一已配置的客户端
    pub async fn refresh_access_token_with_client(
        &self,
        refresh_token: &str,
        client_key: Option<&str>,
    ) -> Result<TokenInfo> {
        let primary = Self::credentials(client_key)?;
        match self
            .refresh_with_credentials(
                refresh_token,
                primary.0,
                &primary.1,
                &primary.2,
                primary.3,
            )
            .await
        {
            Ok(info) => Ok(info),
            Err((status, body)) => {
                let is_client_mismatch = client_key.is_none() && serde_json::from_str::<serde_json::Value>(&body)
                    .ok().is_some_and(|v| matches!(v["error"].as_str(), Some("unauthorized_client" | "invalid_client")));
                let other = if primary.3 { BUILTIN_STANDARD_CLIENT_KEY } else { BUILTIN_GCP_CLIENT_KEY };
                if let Some(fallback) = is_client_mismatch.then(|| Self::credentials(Some(other)).ok()).flatten() {
                    if let Ok(info) = self
                        .refresh_with_credentials(
                            refresh_token,
                            fallback.0,
                            &fallback.1,
                            &fallback.2,
                            fallback.3,
                        )
                        .await
                    {
                        return Ok(info);
                    }
                }
                Err(oauth_failure(status, &body, true))
            }
        }
    }

    /// 获取 Google 账号用户信息
    pub async fn fetch_user_info(&self, access_token: &str) -> Result<GoogleUserInfo> {
        let res = self
            .client
            .get(GOOGLE_USERINFO_URL)
            .bearer_auth(access_token)
            .send()
            .await?;

        let status = res.status();
        let body = res.text().await?;

        if !status.is_success() {
            return Err(anyhow!("Failed to fetch userinfo: status {}", status));
        }

        let user_info: GoogleUserInfo = serde_json::from_str(&body)?;
        Ok(user_info)
    }
}

fn select_pair(key: &'static str, id: String, secret: String, gcp: bool,
    desktop: (Option<&str>, Option<&str>)) -> Result<(&'static str, String, String, bool)> {
    if id.trim().is_empty() && secret.trim().is_empty() {
        return validate_pair(key, desktop.0.unwrap_or_default().into(), desktop.1.unwrap_or_default().into(), gcp);
    }
    validate_pair(key, id, secret, gcp)
}

fn validate_pair(key: &'static str, id: String, secret: String, gcp: bool) -> Result<(&'static str, String, String, bool)> {
    let kind = if gcp { "企业 GCP" } else { "标准" };
    anyhow::ensure!(!id.trim().is_empty() && !secret.trim().is_empty(),
        "凭据缺失：请在设置 → Antigravity OAuth 配置{kind}客户端的 Client ID 和 Client Secret");
    Ok((key, id.trim().into(), secret.trim().into(), gcp))
}

fn oauth_failure(status: reqwest::StatusCode, body: &str, refresh: bool) -> anyhow::Error {
    let json = serde_json::from_str::<serde_json::Value>(body).unwrap_or_default();
    match json["error"].as_str() {
        Some("invalid_grant") if refresh => anyhow!("授权失效（invalid_grant）：请核对 OAuth 客户端，并在设置 → Antigravity OAuth 重新绑定原账号"),
        Some("invalid_grant") => anyhow!("授权码已失效，请重新发起 Google 授权"),
        Some("invalid_client" | "unauthorized_client") => anyhow!("客户端凭据无效，请核对 Client ID 和 Client Secret"),
        Some("access_denied" | "invalid_scope") => anyhow!("Google 拒绝授权，请检查客户端权限和授权范围"),
        _ => anyhow!("Google OAuth 请求失败（HTTP {}），请稍后重试", status.as_u16()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_and_grant_errors_are_distinct() {
        assert!(validate_pair("test", "id".into(), " ".into(), false).unwrap_err().to_string().contains("凭据缺失"));
        let status = reqwest::StatusCode::BAD_REQUEST;
        let grant = oauth_failure(status, r#"{"error":"invalid_grant","detail":"private"}"#, true).to_string();
        assert!(grant.contains("授权失效") && !grant.contains("private"));
        assert!(oauth_failure(status, r#"{"error":"invalid_client"}"#, true).to_string().contains("凭据无效"));
    }

    #[test]
    fn desktop_defaults_never_complete_partial_custom_credentials() {
        let defaults = (Some("desktop"), Some("public-value"));
        let key = BUILTIN_STANDARD_CLIENT_KEY;
        assert_eq!(select_pair(key, "".into(), "".into(), false, defaults).unwrap().1, "desktop");
        assert_eq!(select_pair(key, "own".into(), "value".into(), false, defaults).unwrap().1, "own");
        assert!(select_pair(key, "own".into(), "".into(), false, defaults).is_err());
        assert!(select_pair(key, "".into(), "".into(), false, (None, None)).is_err());
    }

    #[test]
    fn resolves_personal_and_enterprise_clients() {
        std::env::set_var(ENV_STANDARD_CLIENT_ID, "test-std-client-id");
        std::env::set_var(ENV_STANDARD_CLIENT_SECRET, "test-std-secret");
        std::env::set_var(ENV_GCP_CLIENT_ID, "test-gcp-client-id");
        std::env::set_var(ENV_GCP_CLIENT_SECRET, "test-gcp-secret");

        let (key_std, id_std, _, gcp_std) = OAuthClient::resolve_client_credentials(None);
        assert_eq!(key_std, BUILTIN_STANDARD_CLIENT_KEY);
        assert_eq!(id_std, "test-std-client-id");
        assert!(!gcp_std);

        let (key_ent, id_ent, _, gcp_ent) =
            OAuthClient::resolve_client_credentials(Some("antigravity_gcp"));
        assert_eq!(key_ent, BUILTIN_GCP_CLIENT_KEY);
        assert_eq!(id_ent, "test-gcp-client-id");
        assert!(gcp_ent);

        let (url_ent, resolved) = OAuthClient::build_auth_url_with_client(
            "http://localhost:1234/oauth-callback",
            "st",
            Some("enterprise"),
        );
        assert_eq!(resolved, BUILTIN_GCP_CLIENT_KEY);
        assert!(url_ent.contains("test-gcp-client-id"));
        assert!(url_ent.contains("include_granted_scopes=true"));

        std::env::remove_var(ENV_STANDARD_CLIENT_ID);
        std::env::remove_var(ENV_STANDARD_CLIENT_SECRET);
        std::env::remove_var(ENV_GCP_CLIENT_ID);
        std::env::remove_var(ENV_GCP_CLIENT_SECRET);
    }

    #[test]
    fn legacy_antigravity_enterprise_key_maps_to_standard_client() {
        // Legacy accounts store oauth_client_key="antigravity_enterprise" with is_gcp_tos=false.
        assert_eq!(
            OAuthClient::client_key(Some("antigravity_enterprise")),
            BUILTIN_STANDARD_CLIENT_KEY
        );
        assert_eq!(
            OAuthClient::client_key(Some("enterprise")),
            BUILTIN_GCP_CLIENT_KEY
        );
        assert_eq!(
            OAuthClient::client_key(Some("antigravity_gcp")),
            BUILTIN_GCP_CLIENT_KEY
        );
    }
}
