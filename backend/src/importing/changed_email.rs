//! A manually submitted single import after a confirmed email change.
//! Read configuration from the original CPR record, never its login material.
use super::{Import, Settings, admin, fault, query};
use gateway_plugin_sdk::{PluginFault, client::HostClient};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    request_id: String,
    pub(super) change_request_id: String,
    password: String,
    totp_secret: String,
}

fn replace_address(text: &str, old: &str, new: &str) -> String {
    let part = |c: char| c.is_ascii_alphanumeric() || ".@_+-".contains(c);
    let lower = text.to_ascii_lowercase();
    let mut output = String::new();
    let mut pos = 0;
    for (start, _) in lower.match_indices(&old.to_ascii_lowercase()) {
        let end = start + old.len();
        if text[..start].chars().next_back().is_some_and(part)
            || text[end..].chars().next().is_some_and(part)
        {
            continue;
        }
        output.push_str(&text[pos..start]);
        output.push_str(new);
        pos = end;
    }
    output.push_str(&text[pos..]);
    output
}

async fn configuration(
    host: &HostClient,
    id: &str,
    old: &str,
    new: &str,
) -> Result<Value, PluginFault> {
    let data = admin(
        host,
        "GET",
        &query("/api/admin/accounts/detail", &[("accountId", id)]),
        None,
    )
    .await?;
    let a = &data["account"];
    let invalid = || fault("原账号身份或配置不完整，无法沿用配置");
    if a["id"] != id
        || !crate::eligible(a)
        || !a["email"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(old))
        || !["userId", "accountId"]
            .iter()
            .all(|key| a[*key].as_str().is_some_and(|v| !v.is_empty()))
        || !a["quotaSettings"].is_object()
        || !a["autoUseQuotaCredits"].is_boolean()
        || a.get("concurrencyLimit").is_none()
        || a.get("notes").is_none()
    {
        return Err(invalid());
    }
    let mut group_ids = a["groups"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|g| g["id"].as_str().ok_or_else(invalid))
        .collect::<Result<Vec<_>, _>>()?;
    group_ids.sort_unstable();
    let proxy = crate::proxies::binding(host, a).await?;
    let name = a["name"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(old);
    let notes = a["notes"].as_str().unwrap_or_default();
    let login_note = crate::notes_valid(a);
    if !login_note && notes.contains("----") {
        return Err(fault("原备注含有格式不明的登录资料，请核对后再导入"));
    }
    let notes = if login_note {
        String::new()
    } else {
        replace_address(notes, old, new)
    };
    Ok(json!({
        "id":id, "email":old, "workspace":a["accountId"], "user":a["userId"],
        "name":replace_address(name, old, new), "platformIcon":a["platformIcon"],
        "loginNote":login_note, "transport":data["credentialConfiguration"]["transport"],
        "proxy":proxy, "endpoint":a["outboundProxyEndpoint"],
        "quotaSettings":a["quotaSettings"], "autoUseQuotaCredits":a["autoUseQuotaCredits"],
        "settings":{"notes":notes, "enabled":a["enabled"], "concurrencyLimit":a["concurrencyLimit"],
            "weight":a["weight"], "modelAccess":a["modelAccess"], "groupIds":group_ids}
    }))
}

pub(super) async fn prepare(host: &HostClient, input: Request) -> Result<Import, PluginFault> {
    let (id, old, new) = crate::email_change::import_source(host, &input.change_request_id).await?;
    let source = configuration(host, &id, &old, &new).await?;
    let invalid = || fault("原账号配置不支持导入");
    let settings: Settings =
        serde_json::from_value(source["settings"].clone()).map_err(|_| invalid())?;
    Ok(Import {
        request_id: input.request_id,
        email: new,
        password: input.password,
        totp_secret: input.totp_secret,
        name: source["name"].as_str().ok_or_else(invalid)?.into(),
        workspace_id: source["workspace"].as_str().ok_or_else(invalid)?.into(),
        transport: source["transport"].as_str().ok_or_else(invalid)?.into(),
        outbound_proxy_id: source["proxy"]["id"].as_str().unwrap_or_default().into(),
        login_proxy_url: String::new(),
        save_login_notes: source["loginNote"] == true,
        settings,
        source,
    })
}

pub(super) async fn recheck(host: &HostClient, snapshot: &Value) -> Result<(), PluginFault> {
    let source = &snapshot["source"];
    if source.is_null() {
        return Ok(());
    }
    let current = configuration(
        host,
        source["id"].as_str().unwrap_or_default(),
        source["email"].as_str().unwrap_or_default(),
        snapshot["email"].as_str().unwrap_or_default(),
    )
    .await?;
    if current != *source {
        return Err(fault("原账号配置已变化，已停止导入"));
    }
    Ok(())
}

pub(super) fn verify_identity(source: &Value, a: &Value) -> Result<(), PluginFault> {
    if !source.is_null()
        && (a["id"] == source["id"]
            || a["userId"] != source["user"]
            || a["accountId"] != source["workspace"])
    {
        return Err(fault("导入账号与原用户或工作区不匹配"));
    }
    Ok(())
}

pub(super) async fn apply_quota(
    host: &HostClient,
    source: &Value,
    a: &Value,
) -> Result<(), PluginFault> {
    let mut update = json!({"accountIds":[a["id"]]});
    let mut changed = false;
    for field in ["quotaSettings", "autoUseQuotaCredits"] {
        if source[field] != a[field] {
            update[field] = source[field].clone();
            changed = true;
        }
    }
    if changed {
        admin(
            host,
            "POST",
            "/api/admin/accounts/batch-update",
            Some(update),
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn address_replacement_is_literal_and_bounded() {
        assert_eq!(
            replace_address(
                "团队 A+B@old.test，a+b@old.test / xa+b@old.test / a+b@old.test.org",
                "a+b@old.test",
                "a+b@new.test"
            ),
            "团队 a+b@new.test，a+b@new.test / xa+b@old.test / a+b@old.test.org"
        );
    }
    #[test]
    fn other_user_workspace_or_same_record_cannot_receive_settings() {
        let source = json!({"id":"old","workspace":"w","user":"u"});
        let a = json!({"id":"new","accountId":"w","userId":"u"});
        assert!(verify_identity(&source, &a).is_ok());
        for (key, value) in [("id", "old"), ("accountId", "x"), ("userId", "x")] {
            let mut wrong = a.clone();
            wrong[key] = json!(value);
            assert!(verify_identity(&source, &wrong).is_err());
        }
    }
}
