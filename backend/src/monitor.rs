//! 只读管理查询不占用任务锁。队列快照仅供观测，写入前另行读取
use crate::{account_detail, fault, importing::valid_id, now};
use gateway_plugin_sdk::{
    PluginFault,
    call::{
        management::ManagementRequest,
        queues::{AccountQueues, QueueQuery},
    },
    client::{HostClient, TypedCall},
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    account_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Subscription {
    account_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    page: u16,
}

async fn queues(host: &HostClient, ids: Vec<String>) -> Result<Vec<AccountQueues>, PluginFault> {
    host.queues()
        .snapshot(QueueQuery {
            account_ids: ids,
            client_key_ids: vec![],
        })
        .await
        .map(|snapshot| snapshot.accounts)
        .map_err(|_| fault("无法读取账号实时队列，请稍后重试"))
}

pub async fn idle_check(host: &HostClient, id: &str) -> Result<(), PluginFault> {
    let rows = queues(host, vec![id.to_owned()]).await?;
    let row = rows.first().ok_or_else(|| fault("无法读取账号实时队列"))?;
    for pool in [row.ordinary, row.reserved] {
        match (pool.in_flight, pool.waiting) {
            (Some(0), Some(0)) => (),
            (Some(_), Some(_)) => {
                return Err(fault("账号仍有在途或排队请求，已停止操作，请空闲后重试"));
            }
            _ => {
                return Err(fault(
                    "无法读取账号实时队列，已停止操作，请检查宿主运行状态",
                ));
            }
        }
    }
    Ok(())
}

pub async fn read(call: TypedCall<ManagementRequest>) -> Result<Value, PluginFault> {
    let invalid = || fault("管理查询参数无效");
    if !call.request.query.is_empty() || call.payload.len() > 16384 {
        return Err(invalid());
    }
    let host = &call.host;
    match (call.request.method.as_str(), call.request.path.as_str()) {
        ("GET", "api/accounts") if call.payload.is_empty() => crate::account_page(host, 1).await,
        ("POST", "api/account-page") => {
            let input: Page = serde_json::from_slice(&call.payload).map_err(|_| invalid())?;
            if !(2..=100).contains(&input.page) {
                return Err(invalid());
            }
            crate::account_page(host, input.page).await
        }
        ("POST", "api/queues") => {
            let input: Selection = serde_json::from_slice(&call.payload).map_err(|_| invalid())?;
            let ids = input.account_ids;
            let mut seen = std::collections::HashSet::new();
            if !(1..=100).contains(&ids.len())
                || ids.iter().any(|id| !valid_id(id) || !seen.insert(id))
            {
                return Err(invalid());
            }
            let accounts = queues(host, ids).await?;
            Ok(json!({"accounts":accounts, "observedAt":now()}))
        }
        ("POST", "api/subscription") => {
            let input: Subscription =
                serde_json::from_slice(&call.payload).map_err(|_| invalid())?;
            let id = input.account_id;
            if !valid_id(&id) {
                return Err(invalid());
            }
            if !crate::host::load(host).await?.0.enabled {
                return Err(fault("插件已关闭，请先打开插件开关"));
            }
            account_detail(host, &id).await?;
            let subscription = host
                .accounts()
                .get_subscription((id, None))
                .await
                .map_err(|_| fault("订阅查询失败，请稍后重试"))?;
            // upstream 可能含账号和账单标识，只返回展示所需的标准字段
            Ok(json!({"subscription":subscription.map(|s| json!({
                "planType":s.plan_type, "isActive":s.is_active, "expiresAt":s.expires_at,
                "isDelinquent":s.is_delinquent, "graceEndsAt":s.grace_ends_at,
                "willRenew":s.will_renew, "observedAt":s.observed_at
            }))}))
        }
        _ => Err(invalid()),
    }
}
