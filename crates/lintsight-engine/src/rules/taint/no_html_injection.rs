//! no-html-injection（CWE-79 XSS，O1b 首批新 checker）：
//! 外部可控输入未 HTML 清洗抵达**明确的 HTML sink**：React `dangerouslySetInnerHTML`、
//! DOM `innerHTML`/`outerHTML` 赋值、`document.write`/`writeln`。
//! 与 M1 `lintsight/no-innerhtml-assignment` 互补（数据流版；同位置由 supersedes 抑制语法版）。
//!
//! falsePositives / 边界（评审后收窄）：
//! - **不包含**服务端响应 sink `res.send/res.write/res.end`：这些方法可输出 JSON/纯文本/
//!   流（Content-Type 决定语义），无框架响应模型时误报过高（O1b review FP 实证）；
//!   服务端 HTML 输出模型留待独立规则/框架层评审；
//! - 不包含 `<a href>` / `javascript:` 协议等可选 JSX 属性规则；
//! - JSX spread 传入的 `dangerouslySetInnerHTML` 不解析（仅显式属性/表达式容器）。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

pub(crate) const NO_HTML_INJECTION_TABLES: TaintTables = TaintTables {
    name: "no-html-injection",
    sources: &[],
    member_sources: &[
        ("req", "query"),
        ("req", "body"),
        ("req", "params"),
        ("req", "headers"),
        ("req", "cookies"),
        ("request", "query"),
        ("request", "body"),
        ("request", "params"),
        ("request", "headers"),
        ("request", "cookies"),
        ("ctx", "query"),
        ("ctx", "request"),
    ],
    propagators: &[],
    sanitizers: &[("", "parseInt"), ("", "parseFloat"), ("", "Number")],
    sinks: &[
        ("jsx", "dangerouslySetInnerHTML"),
        ("dom", "innerHTML"),
        ("dom", "outerHTML"),
        ("document", "write"),
        ("document", "writeln"),
    ],
    sink_arg_index: 0,
    anchored_concat_clean: false,
    global_calls: &["parseInt", "parseFloat", "Number"],
    global_objects: &["document"],
    options_url_keys: false,
};

/// no-html-injection：请求输入未清洗抵达 HTML 输出 sink。
pub(crate) struct NoHtmlInjection;

impl EngineRule for NoHtmlInjection {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-html-injection"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &NO_HTML_INJECTION_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "error",
                message: format!(
                    "Untrusted input from {} reaches {}.{} without HTML sanitization; render as text or sanitize HTML. (no-html-injection)",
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
