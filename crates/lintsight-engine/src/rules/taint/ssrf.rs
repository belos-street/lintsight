//! no-ssrf（CWE-918 服务端请求伪造，FR-303 stretch）：
//! 用户可控 URL 抵达服务端出站请求——可打内网（169.254.169.254 元数据/内网 IP）。
//! sink 覆盖 fetch（解构/全局）+ axios（方法调用 + options 对象裸调用）+ node
//! http/https 常用方法；options 对象形态（axios({ url })）由引擎的
//! options-object 污染形态识别（URL 语义键 url/uri/baseURL/hostname）。
//! O1a 绑定感知：axios/http/https 需绑定到对应包/内置模块；仅未绑定的全局
//! `fetch` 通过 global_calls 白名单允许（局部遮蔽 fetch 不报）；请求源需参数/
//! 解构/类型标注角色（局部对象与任意 `foo.req.query` 不报）。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

pub(crate) const SSRF_TABLES: TaintTables = TaintTables {
    name: "no-ssrf",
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
    propagators: &[("path", "join")],
    sanitizers: &[("", "parseInt"), ("", "parseFloat"), ("", "Number")],
    sinks: &[
        ("", "fetch"),
        ("", "axios"),
        ("axios", "get"),
        ("axios", "post"),
        ("axios", "put"),
        ("axios", "delete"),
        ("axios", "request"),
        ("http", "get"),
        ("http", "request"),
        ("https", "get"),
        ("https", "request"),
    ],
    sink_arg_index: 0,
    anchored_concat_clean: false,
    global_calls: &["fetch", "parseInt", "parseFloat", "Number"],
    global_objects: &[],
    options_url_keys: true,
};

/// no-ssrf：外部可控 URL 未验证（host allowlist）抵达服务端出站请求。
pub(crate) struct NoSsrf;

impl EngineRule for NoSsrf {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-ssrf"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &SSRF_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "error",
                message: format!(
                    "Untrusted input from {} reaches {}.{} without validation; validate the URL against a host allowlist (SSRF can reach internal networks). (no-ssrf)",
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
