//! no-open-redirect（CWE-601 开放重定向，M3 召回扩充，P0 提案 no-open-redirect
//! 正名落地）：外部可控 URL 未以「精确匹配」校验即进入重定向 sink。
//! 注意：allowlist 子串/includes 匹配（juice-shop 埋洞形态）不阻止
//! `https://allowed.com.evil.io` 绕过——本规则对「可变量直达 sink」报，
//! 报告文案强调精确匹配；经 `===` 校验的分支控制流不可判（v0 过程内口径），
//! 保守报告 + confidence medium。
//! 解构形态（`({ query }, res) => res.redirect(query.to)`）由框架参数角色承载：
//! 请求/响应参数（名字或 TS 类型标注 Request/Response/Context）按角色+成员匹配；
//! 局部 `res` 对象、任意 `foo.req.query` 与普通局部解构不被当作请求/响应对象
//! （O1a falsePositives 边界）。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

pub(crate) const OPEN_REDIRECT_TABLES: TaintTables = TaintTables {
    name: "no-open-redirect",
    sources: &[],
    member_sources: &[
        ("req", "query"),
        ("req", "body"),
        ("req", "params"),
        ("req", "headers"),
        ("request", "query"),
        ("request", "body"),
        ("request", "params"),
        ("ctx", "query"),
        ("ctx", "request"),
    ],
    propagators: &[],
    sanitizers: &[("", "parseInt"), ("", "parseFloat"), ("", "Number")],
    sinks: &[
        ("res", "redirect"),
        ("response", "redirect"),
        ("ctx", "redirect"),
        ("c", "redirect"),
        ("res", "location"),
        ("response", "location"),
    ],
    sink_arg_index: 0,
    anchored_concat_clean: true,
    global_calls: &["parseInt", "parseFloat", "Number"],
    global_objects: &[],
    options_url_keys: false,
};

/// no-open-redirect：用户可控 URL 直达重定向 sink。
/// span = 重定向调用表达式；pathEvents = source→sink 证据链。
pub(crate) struct NoOpenRedirect;

impl EngineRule for NoOpenRedirect {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-open-redirect"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &OPEN_REDIRECT_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "warning",
                message: format!(
                    "Untrusted input from {} reaches {}.{} without exact-match validation; open redirect enables phishing—allowlist with === on the full URL (substring/includes matching is bypassable). (no-open-redirect)",
                    hit.events
                        .first()
                        .map(|e| e.node.as_str())
                        .unwrap_or("request input"),
                    hit.func.0,
                    hit.func.1,
                ),
                span: hit.span,
                path_events: hit.events,
            })
            .collect()
    }
}
