//! 通过公开代理目录与精确账号关联确认启用状态，保存无认证信息的版本快照

use crate::host::{admin, fault, query};
use gateway_plugin_sdk::{PluginFault, client::HostClient};
use serde::Deserialize;
use serde_json::{Value, json};

const INVALID: &str = "账号代理状态无法确认，已停止操作";
const MAX_PAGES: u64 = 100;

#[derive(Deserialize)]
struct Page<T> {
    items: Vec<T>,
    page: Pagination,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pagination {
    page: u64,
    total_pages: u64,
}

impl Pagination {
    fn last(&self, requested: u64, empty: bool) -> Result<bool, PluginFault> {
        if self.page != requested
            || self.total_pages > MAX_PAGES
            || (self.total_pages < requested && !(self.total_pages == 0 && requested == 1 && empty))
        {
            return Err(fault(INVALID));
        }
        Ok(requested >= self.total_pages)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proxy {
    id: String,
    endpoint: String,
    has_authentication: bool,
    enabled: bool,
    revision: u64,
}

#[derive(Deserialize)]
struct Account {
    id: String,
}

async fn contains_account(
    host: &HostClient,
    proxy_id: &str,
    account_id: &str,
    email: &str,
) -> Result<bool, PluginFault> {
    for page in 1..=MAX_PAGES {
        let value = admin(
            host,
            "GET",
            &query(
                "/api/admin/proxies/accounts",
                &[
                    ("proxyId", proxy_id),
                    ("search", email),
                    ("page", &page.to_string()),
                    ("pageSize", "200"),
                ],
            ),
            None,
        )
        .await?;
        let data: Page<Account> = serde_json::from_value(value).map_err(|_| fault(INVALID))?;
        let last = data.page.last(page, data.items.is_empty())?;
        if data.items.iter().any(|account| account.id == account_id) {
            return Ok(true);
        }
        if last {
            return Ok(false);
        }
    }
    Err(fault(INVALID))
}

// 只有宿主明确返回空代理时才是直连；缺失或格式异常不能作为直连降级
pub fn endpoint(account: &Value) -> Result<Option<&str>, PluginFault> {
    match account.get("outboundProxyEndpoint") {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        _ => Err(fault(INVALID)),
    }
}

pub async fn binding(host: &HostClient, account: &Value) -> Result<Value, PluginFault> {
    let Some(endpoint) = endpoint(account)? else {
        return Ok(Value::Null);
    };
    let id = account["id"].as_str().ok_or_else(|| fault(INVALID))?;
    let email = account["email"].as_str().ok_or_else(|| fault(INVALID))?;
    let mut binding = None;
    for page in 1..=MAX_PAGES {
        let value = admin(
            host,
            "GET",
            &query(
                "/api/admin/proxies",
                &[("page", &page.to_string()), ("pageSize", "200")],
            ),
            None,
        )
        .await?;
        let data: Page<Proxy> = serde_json::from_value(value).map_err(|_| fault(INVALID))?;
        let last = data.page.last(page, data.items.is_empty())?;
        for proxy in data.items.iter().filter(|proxy| proxy.endpoint == endpoint) {
            // 同一 endpoint 可对应不同认证信息，必须查到精确账号关联才能选定代理
            if !contains_account(host, &proxy.id, id, email).await? {
                continue;
            }
            if !proxy.enabled {
                return Err(fault("原账号绑定代理已禁用，请启用后重试；不会改用直连"));
            }
            if proxy.id.is_empty() || proxy.revision == 0 || binding.is_some() {
                return Err(fault(INVALID));
            }
            binding = Some(json!({
                "id": proxy.id,
                "revision": proxy.revision,
                "hasAuthentication": proxy.has_authentication,
            }));
        }
        if last {
            return binding.ok_or_else(|| fault(INVALID));
        }
    }
    Err(fault(INVALID))
}

// 单账号导出仅在内存中解析，不将凭据或代理认证写入日志和状态。
pub async fn export_url(host: &HostClient, account: &Value) -> Result<String, PluginFault> {
    let id = account["id"]
        .as_str()
        .filter(|id| !id.is_empty() && !id.contains(','))
        .ok_or_else(|| fault("账号 ID 无效"))?;
    let data = admin(
        host,
        "GET",
        &query(
            "/api/admin/accounts/export",
            &[("accountIds", id), ("confirm", "export_sensitive_accounts")],
        ),
        None,
    )
    .await?;
    parse_export(&data, account).map(str::to_owned)
}

fn parse_export<'a>(data: &'a Value, account: &Value) -> Result<&'a str, PluginFault> {
    let Some([doc]) = data["documents"].as_array().map(Vec::as_slice) else {
        return Err(fault("账号导出结果应仅包含一份文档"));
    };
    if !account["provider"].is_string() || doc["provider"] != account["provider"] {
        return Err(fault("账号导出平台不匹配"));
    }
    // CPR 3.66 将标准 accounts 提升至文档顶层，旧格式保留在 document 下。
    let accounts = match (doc.get("accounts"), doc.get("document")) {
        (Some(accounts), None) => accounts,
        (None, Some(inner)) => &inner["accounts"],
        _ => return Err(fault("账号导出文档格式无效")),
    };
    let Some([exported]) = accounts.as_array().map(Vec::as_slice) else {
        return Err(fault("账号导出结果应仅包含一个账号"));
    };
    // FileAccount 不含本地 id，accountId 是上游工作区。代理成员列表只提供部分身份字段。
    let matches = match exported.get("id") {
        Some(id) => id == &account["id"],
        None => {
            let identity = match account["email"].as_str().filter(|s| !s.is_empty()) {
                Some(email) => exported["email"] == email,
                None => account["name"]
                    .as_str()
                    .is_some_and(|name| !name.is_empty() && exported["label"] == name),
            };
            identity
                && account["authenticationKind"].is_string()
                && exported["authenticationKind"] == account["authenticationKind"]
                && ["accountId", "userId"].iter().all(|&key| {
                    account
                        .get(key)
                        .is_none_or(|expected| exported[key] == *expected)
                })
        }
    };
    if !matches {
        return Err(fault("导出账号与原账号不匹配"));
    }
    exported["outboundProxyUrl"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fault("导出账号缺少代理地址，请检查代理绑定"))
}

pub fn validate_url(address: &str, endpoint: &str, require_auth: bool) -> Result<(), PluginFault> {
    let mut parsed = url::Url::parse(address).map_err(|_| fault("登录代理地址无效"))?;
    if !["http", "https", "socks5", "socks5h"].contains(&parsed.scheme())
        || parsed.host_str().is_none()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(fault("登录代理协议无效"));
    }
    if require_auth && parsed.username().is_empty() && parsed.password().is_none() {
        return Err(fault("所选代理需要认证，请补填代理用户名和密码"));
    }
    parsed.set_username("").map_err(|_| fault("登录代理无效"))?;
    parsed
        .set_password(None)
        .map_err(|_| fault("登录代理无效"))?;
    let endpoint = url::Url::parse(endpoint).map_err(|_| fault("代理地址无效"))?;
    if parsed != endpoint {
        return Err(fault("登录代理与所选 CPR 代理地址不一致"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_export_requires_the_requested_local_id() {
        let account = json!({"id":"local_1","provider":"openai"});
        let address = "socks5://fixture:pass@127.0.0.1:21001";
        let mut data = json!({"documents":[{"provider":"openai","document":{"accounts":[
            {"id":"local_1","outboundProxyUrl":address}
        ]}}]});
        assert_eq!(parse_export(&data, &account).unwrap(), address);
        data["documents"][0]["document"]["accounts"][0]["id"] = json!("local_2");
        assert!(parse_export(&data, &account).is_err());
    }

    #[test]
    fn standard_export_requires_one_matching_account() {
        let account = json!({"id":"local_1","provider":"openai","authenticationKind":"oauth",
            "email":"one@example.com","accountId":"workspace","userId":"user_1"});
        let address = "http://fixture:pass@127.0.0.1:21001/";
        let exported = json!({"authenticationKind":"oauth","email":"one@example.com",
            "accountId":"workspace","userId":"user_1","outboundProxyUrl":address});
        let doc = json!({"provider":"openai","accounts":[exported]});
        assert_eq!(
            parse_export(&json!({"documents":[doc]}), &account).unwrap(),
            address
        );
        for docs in [
            json!([]),
            json!([doc, doc]),
            json!([{"provider":"other","accounts":[exported]}]),
            json!([{"provider":"openai","accounts":[exported, exported]}]),
            json!([{"provider":"openai","accounts":[exported],"document":{"accounts":[exported]}}]),
        ] {
            assert!(parse_export(&json!({"documents":docs}), &account).is_err());
        }
        for key in [
            "id",
            "authenticationKind",
            "email",
            "accountId",
            "userId",
            "outboundProxyUrl",
        ] {
            let mut data = json!({"documents":[doc]});
            data["documents"][0]["accounts"][0][key] = Value::Null;
            assert!(parse_export(&data, &account).is_err(), "{key}");
        }
    }

    #[test]
    fn bound_proxy_must_match_endpoint_and_required_authentication() {
        let endpoint = "http://127.0.0.1:21001/";
        assert!(validate_url("http://fixture:pass@127.0.0.1:21001", endpoint, true).is_ok());
        assert!(validate_url(endpoint, endpoint, true).is_err());
        assert!(validate_url("http://fixture:pass@127.0.0.1:21002", endpoint, true).is_err());
    }

    #[test]
    fn only_explicit_empty_proxy_is_direct() {
        for value in [Value::Null, json!("")] {
            assert_eq!(
                endpoint(&json!({"outboundProxyEndpoint": value})).unwrap(),
                None
            );
        }
        assert_eq!(
            endpoint(&json!({"outboundProxyEndpoint": "http://127.0.0.1:21001"})).unwrap(),
            Some("http://127.0.0.1:21001")
        );
        for account in [json!({}), json!({"outboundProxyEndpoint": false})] {
            assert!(endpoint(&account).is_err());
        }
    }
}
