//! no-code-injection（CWE-94/95 动态代码注入，O1b 首批新 checker）：
//! 外部可控输入未验证抵达 eval / Function / node:vm 动态代码执行 sink。
//! 与引擎语法版 `no-eval` 互补：本条为绑定感知数据流版，仅污染流到达时报告；
//! 与 `no-eval` 同位置重叠由注册表 `supersedes: ["lintsight-engine/no-eval"]`
//! 在合并层消解（engine→engine，避免同 span 重复报告）。
//! falsePositives / 边界：动态 `require`/callee 别名不解析；自定义同名局部函数不报
//! （绑定感知）；`parseInt/parseFloat/Number` 数值转换视为 sanitizer。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

pub(crate) const NO_CODE_INJECTION_TABLES: TaintTables = TaintTables {
    name: "no-code-injection",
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
        ("", "eval"),
        ("", "Function"),
        ("vm", "runInContext"),
        ("vm", "runInNewContext"),
        ("vm", "runInThisContext"),
        ("vm", "compileFunction"),
    ],
    sink_arg_index: 0,
    anchored_concat_clean: false,
    global_calls: &["eval", "Function", "parseInt", "parseFloat", "Number"],
    global_objects: &[],
    options_url_keys: false,
};

/// no-code-injection：请求输入未验证进入动态代码执行 sink。
pub(crate) struct NoCodeInjection;

impl EngineRule for NoCodeInjection {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-code-injection"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &NO_CODE_INJECTION_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "error",
                message: format!(
                    "Untrusted input from {} reaches {}.{} dynamic code execution; avoid eval/Function/vm or pass only static code. (no-code-injection)",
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
