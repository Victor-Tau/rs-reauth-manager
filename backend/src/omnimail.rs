//! One-shot OmniMail configuration and domain checks. Only the host and timeout belong in settings.
use crate::{Manager, email_change::normalize_suffix, host::fault};
use gateway_plugin_sdk::{PluginFault, call::management::ManagementRequest, client::TypedCall};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{io::AsyncWriteExt, sync::Mutex, time::timeout};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Probe {
    host: String,
    timeout_seconds: u8,
    access_token: Option<String>,
    login: Option<Login>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Login {
    email: String,
    password: String,
    device_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mfa_code: Option<String>,
}

impl Login {
    fn validate(&self) -> Result<(), PluginFault> {
        let (local, domain) = self.email.split_once('@').unwrap_or_default();
        if local.is_empty()
            || domain.is_empty()
            || domain.contains('@')
            || self.email.len() > 254
            || self.email.contains(char::is_whitespace)
            || self.email.contains(char::is_control)
            || self.password.is_empty()
            || self.password.len() > 1024
            || self.device_name.trim().is_empty()
            || self.device_name.chars().count() > 64
            || self.device_name.contains(char::is_control)
            || self.mfa_code.as_ref().is_some_and(|code| {
                code.trim().is_empty() || code.len() > 128 || code.contains(char::is_control)
            })
        {
            return Err(fault(
                "请检查 OmniMail 登录邮箱、密码、设备名称和 MFA 验证码",
            ));
        }
        Ok(())
    }
}

pub fn normalize_host(host: &str) -> Result<String, PluginFault> {
    let invalid = || fault("OmniMail API 地址无效，请填写 HTTPS 站点域名");
    let name = normalize_suffix(host).map_err(|_| invalid())?;
    if host.contains('@')
        || !name
            .rsplit('.')
            .next()
            .is_some_and(|tld| tld.starts_with(|c: char| c.is_ascii_alphabetic()))
    {
        return Err(invalid());
    }
    Ok(name)
}

pub fn validate_timeout(seconds: u8) -> Result<(), PluginFault> {
    if !(2..=10).contains(&seconds) {
        return Err(fault("OmniMail 超时必须为 2 至 10 秒"));
    }
    Ok(())
}

pub async fn check(
    manager: Arc<Mutex<Manager>>,
    call: TypedCall<ManagementRequest>,
) -> Result<Value, PluginFault> {
    let invalid = || fault("OmniMail 请求格式无效");
    if call.request.method != "POST" || !call.request.query.is_empty() || call.payload.len() > 4096
    {
        return Err(invalid());
    }
    let probe: Probe = serde_json::from_slice(&call.payload).map_err(|_| invalid())?;
    let host = normalize_host(&probe.host)?;
    validate_timeout(probe.timeout_seconds)?;
    let mut input = json!({"host":host, "timeoutSeconds":probe.timeout_seconds});
    let password_login = probe.login.is_some();
    let authenticated = password_login || probe.access_token.is_some();
    if let Some(login) = probe.login {
        if probe.access_token.is_some() {
            return Err(invalid());
        }
        login.validate()?;
        input["login"] = json!(login);
    } else if let Some(token) = probe.access_token {
        if !token.starts_with("om_at_")
            || !(7..=1030).contains(&token.len())
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(fault("请填写 OmniMail 短期 Access Token"));
        }
        input["accessToken"] = Value::String(token);
    }
    static RUNNING: Mutex<()> = Mutex::const_new(());
    let _guard = RUNNING
        .try_lock()
        .map_err(|_| fault("已有 OmniMail 检测在进行中"))?;
    // Release the manager lock before DNS/TLS so background tasks can keep advancing.
    let mut command = manager.lock().await.runtime.omnimail_command()?;
    let failed = || fault("OmniMail 检测进程异常");
    let timed_out = || {
        if password_login {
            fault("OmniMail 请求超时，请在设备管理中核对此次登录并撤销残留会话")
        } else {
            fault("OmniMail 请求超时，请检查网络或调整超时")
        }
    };
    // Password mode has three bounded requests: issue, read domains, revoke.
    let budget = u64::from(probe.timeout_seconds) * if password_login { 3 } else { 1 };
    let output = timeout(Duration::from_secs(budget + 1), async {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| failed())?;
        let mut stdin = child.stdin.take().ok_or_else(failed)?;
        stdin
            .write_all(&serde_json::to_vec(&input).map_err(|_| invalid())?)
            .await
            .map_err(|_| failed())?;
        drop(stdin);
        child.wait_with_output().await.map_err(|_| failed())
    })
    .await
    .map_err(|_| timed_out())??;
    if !output.status.success() || output.stdout.len() > 70000 {
        return Err(failed());
    }
    let result: Value = serde_json::from_slice(&output.stdout).map_err(|_| failed())?;
    match result["error"].as_str() {
        Some("http") => Err(fault(match result["status"].as_u64() {
            Some(401) => "OmniMail 令牌已失效或无效，请重新填写",
            Some(403) => "OmniMail 拒绝访问，请检查权限",
            Some(404) => "未找到 OmniMail 接口，请检查站点地址",
            Some(429) => "OmniMail 请求过于频繁，请稍后再试",
            Some(300..=399) => "OmniMail 返回重定向，请填写最终 HTTPS 地址",
            _ => "OmniMail 服务返回异常 HTTP 状态",
        })),
        Some("login") => Err(fault("OmniMail 登录失败，请检查邮箱、密码和 MFA 验证码")),
        Some("session") => Err(fault(
            "未能确认 OmniMail 会话已撤销，请在设备管理中核对并撤销本次登录",
        )),
        Some("timeout") => Err(timed_out()),
        Some("network") => Err(fault("无法连接 OmniMail，请检查域名和网络")),
        Some("tls") => Err(fault("OmniMail HTTPS 证书或连接验证失败")),
        Some("address") => Err(fault("OmniMail 站点必须解析到公网地址")),
        Some("limit") => Err(fault("OmniMail 响应过大或启用域名超过 256 个")),
        Some(_) => Err(fault("OmniMail 响应格式不符合预期")),
        None if authenticated && result["domains"].is_array() => {
            Ok(json!({"domains":result["domains"]}))
        }
        None if !authenticated && result["mailRefreshInterval"].is_u64() => {
            Ok(json!({"mailRefreshInterval":result["mailRefreshInterval"]}))
        }
        None => Err(failed()),
    }
}
