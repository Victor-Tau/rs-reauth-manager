//! 持久化自动授权筛选、扫描与冷却，不重放不确定写回
use crate::{
    Job, Queue,
    host::{fault, now},
    rows,
};
use gateway_plugin_sdk::{PluginFault, client::HostClient};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const BLOCKED: u64 = 9_007_199_254_740_991;

// 旧版本的时间戳和人工核对标记保持原格式，只有临时故障需要额外计数。
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Attempt {
    Stamp(u64),
    Network { at: u64, failures: u8 },
}
impl Attempt {
    pub const BLOCK: Self = Self::Stamp(BLOCKED);

    fn failures(&self) -> u8 {
        match self {
            Self::Network { failures, .. } => *failures,
            Self::Stamp(_) => 0,
        }
    }

    fn ready(&self, time: u64, config: &Automation) -> bool {
        let at = match self {
            Self::Stamp(BLOCKED) => return false,
            Self::Stamp(at) => *at,
            Self::Network { at, failures } if *failures <= config.retry_count => *at,
            Self::Network { .. } => return false,
        };
        time.saturating_sub(at) >= config.cooldown_minutes * 60_000
    }
}

pub fn transient(output: &Value) -> bool {
    let diagnostic = &output["diagnostic"];
    output["event"] == "error"
        && output["code"] == "proxy"
        && diagnostic["httpStatus"].is_null()
        && matches!(diagnostic["stage"].as_str(), Some("authorize" | "web_home" | "web_csrf" | "web_signin"))
        && matches!(diagnostic["reason"].as_str(), Some("dns_failed" | "connection_failed" | "request_timeout"))
}

pub fn record_failure(queue: &mut Queue, position: usize, transient: bool) {
    let job = &mut queue.jobs[position];
    if !job.automatic || job.status != "failed" {
        return;
    }
    let attempt = if transient {
        let failures = queue.auto_attempts.get(&job.account_id)
            .map_or(0, Attempt::failures).saturating_add(1);
        let limit = queue.automation.retry_count;
        if failures <= limit {
            job.log(&format!("网络故障，冷却后若仍匹配，将在扫描时进行第 {failures}/{limit} 次重试"));
        } else {
            job.log("未开启重试或次数已用完，请核对后手动授权");
        }
        Attempt::Network { at: now(), failures }
    } else {
        job.log("已停止该账号的自动重试，请核对后手动授权");
        Attempt::BLOCK
    };
    queue.auto_attempts.insert(job.account_id.clone(), attempt);
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Automation {
    pub enabled: bool,
    pub interval_minutes: u64,
    pub cooldown_minutes: u64,
    #[serde(default)]
    pub retry_count: u8,
    pub all_groups: bool,
    pub group_ids: Vec<String>,
    pub include_ungrouped: bool,
    pub statuses: Vec<String>,
    pub all_plans: bool,
    pub plans: Vec<String>,
    pub enabled_only: bool,
}
impl Default for Automation {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_minutes: 15,
            cooldown_minutes: 1440,
            retry_count: 0,
            all_groups: true,
            group_ids: vec![],
            include_ungrouped: true,
            statuses: vec!["error".into()],
            all_plans: true,
            plans: vec![],
            enabled_only: true,
        }
    }
}
impl Automation {
    pub fn validate(&self) -> Result<(), PluginFault> {
        if !(1..=1440).contains(&self.interval_minutes)
            || !(1..=10080).contains(&self.cooldown_minutes)
            || self.retry_count > 3
            || self.group_ids.len() > 100
            || self.plans.len() > 100
            || self.statuses.is_empty()
            || self.statuses.len() > 10
            || self.statuses.iter().any(|s| {
                ![
                    "normal",
                    "error",
                    "quota_paused",
                    "quota_exhausted",
                    "rate_limited",
                ]
                .contains(&s.as_str())
            })
            || self
                .group_ids
                .iter()
                .chain(self.plans.iter())
                .any(|v| v.is_empty() || v.len() > 128 || v.chars().any(char::is_control))
            || (!self.all_groups && self.group_ids.is_empty() && !self.include_ungrouped)
            || (!self.all_plans && self.plans.is_empty())
        {
            return Err(fault(
                "自动授权参数无效，请检查分组、状态、订阅、扫描间隔、冷却时间和重试次数",
            ));
        }
        Ok(())
    }
    pub fn matches(&self, a: &Value) -> bool {
        let Some(groups) = a["groups"].as_array() else {
            return false;
        };
        let plan = a["planType"]
            .as_str()
            .unwrap_or("unknown")
            .trim()
            .to_lowercase();
        (!self.enabled_only || a["enabled"] == true)
            && self.statuses.iter().any(|s| a["status"] == *s)
            && (self.all_plans || self.plans.contains(&plan))
            && (self.all_groups
                || groups.is_empty() && self.include_ungrouped
                || groups
                    .iter()
                    .any(|g| self.group_ids.iter().any(|id| g["id"] == *id)))
    }
}
pub async fn scan(host: &HostClient, queue: &mut Queue) -> Result<bool, PluginFault> {
    let time = now();
    if !queue.enabled
        || !queue.automation.enabled
        || time.saturating_sub(queue.last_scan_at) < queue.automation.interval_minutes * 60000
    {
        return Ok(false);
    }
    let data = rows(host).await?;
    queue.last_scan_at = time;
    // 保留不确定结果的阻止标记，直到手动授权成功
    let all = data["accounts"]
        .as_array()
        .ok_or_else(|| fault("账号列表格式无效"))?;
    queue.auto_attempts.retain(|id, attempt| {
        all.iter().any(|a| a["id"] == *id)
            && (matches!(attempt, Attempt::Network { .. }) || !attempt.ready(time, &queue.automation))
    });
    let mut slots = 100usize.saturating_sub(queue.jobs.iter().filter(|j| j.active()).count());
    for a in all {
        let Some(id) = a["id"].as_str() else { continue };
        if slots == 0 {
            break;
        }
        let previous = queue.auto_attempts.get(id);
        if !queue.automation.matches(a)
            || a["notesValid"] != true
            || (previous.is_none() && queue.auto_attempts.len() >= 1000)
            || previous.is_some_and(|attempt| !attempt.ready(time, &queue.automation))
            || queue.jobs.iter().any(|j| j.account_id == id && j.active())
            || queue
                .jobs
                .iter()
                .rev()
                .find(|j| j.account_id == id)
                .is_some_and(|j| ["review", "interrupted"].contains(&j.status.as_str()))
        {
            continue;
        }
        queue.jobs.push(Job::queued(
            format!("auto-{}:{id}", uuid::Uuid::new_v4()),
            id.into(),
            true,
        ));
        // 排队和启动前检查也受冷却限制，只有真正发生的网络故障才消耗重试次数。
        let attempt = match previous {
            Some(Attempt::Network { failures, .. }) => Attempt::Network { at: time, failures: *failures },
            _ => Attempt::Stamp(time),
        };
        queue.auto_attempts.insert(id.into(), attempt);
        slots -= 1;
    }
    crate::trim_jobs(queue);
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn retry_budget_and_cooldown_survive_restart() {
        let mut queue = Queue::default();
        queue.automation.cooldown_minutes = 1;
        queue.automation.retry_count = 1;
        let mut job = Job::queued("auto".into(), "fixture".into(), true);
        job.finish("failed", "network");
        queue.jobs.push(job);
        record_failure(&mut queue, 0, true);
        let mut queue: Queue = serde_json::from_value(serde_json::to_value(queue).unwrap()).unwrap();
        let first = &queue.auto_attempts["fixture"];
        let Attempt::Network { at, .. } = first else { panic!() };
        assert!(!first.ready(at + 59_999, &queue.automation));
        assert!(first.ready(at + 60_000, &queue.automation));
        assert!(!first.ready(u64::MAX, &Automation::default()));
        record_failure(&mut queue, 0, true);
        assert!(!queue.auto_attempts["fixture"].ready(u64::MAX, &queue.automation));
        assert!(!Attempt::BLOCK.ready(u64::MAX, &queue.automation));
    }

    #[test]
    fn retry_only_before_authentication() {
        let mut output = json!({"event":"error", "code":"proxy", "diagnostic":{
            "stage":"authorize", "reason":"connection_failed", "httpStatus":null
        }});
        assert!(transient(&output));
        output["diagnostic"]["httpStatus"] = json!(429);
        assert!(!transient(&output));
        output["diagnostic"]["httpStatus"] = Value::Null;
        for stage in ["password", "mfa_verify", "token_exchange", "unknown"] {
            output["diagnostic"]["stage"] = json!(stage);
            assert!(!transient(&output));
        }
    }

    #[test]
    fn selection_intersects_dimensions_and_unions_groups() {
        let mut c = Automation {
            all_groups: false,
            group_ids: vec!["g2".into()],
            include_ungrouped: false,
            all_plans: false,
            plans: vec!["free".into()],
            ..Automation::default()
        };
        let mut a = json!({"enabled":true,"status":"error","planType":" Free ","groups":[{"id":"g1"},{"id":"g2"}]});
        assert!(c.matches(&a));
        a["status"] = json!("normal");
        assert!(!c.matches(&a));
        a["status"] = json!("error");
        a["groups"] = json!([]);
        assert!(!c.matches(&a));
        c.include_ungrouped = true;
        assert!(c.matches(&a));
        a["enabled"] = json!(false);
        assert!(!c.matches(&a));
        c.enabled_only = false;
        assert!(c.matches(&a));
        a["planType"] = json!("plus");
        assert!(!c.matches(&a));
    }
    #[test]
    fn empty_explicit_selections_and_invalid_intervals_are_rejected() {
        let mut c = Automation::default();
        assert!(c.validate().is_ok());
        c.all_plans = false;
        assert!(c.validate().is_err());
        c.plans.push("free".into());
        assert!(c.validate().is_ok());
        c.interval_minutes = 0;
        assert!(c.validate().is_err());
    }
}
