//! no-command-injection（CWE-78 命令注入，FR-303 硬门槛，FR-305 后端扩展首批）：
//! 用户输入（成员表达式 source：req.query/body/params/headers/cookies 及 Koa
//! ctx.request.* 形态）未验证抵达 shell 执行 sink。裸标识符 sink 支持
//! `import { exec } from 'node:child_process'` 的解构导入形态（obj=""约定）。
//! v0 无 sanitizer 表（shell 转义不可靠，正确做法是 execFile + 参数数组）。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

pub(crate) const COMMAND_INJECTION_TABLES: TaintTables = TaintTables {
    name: "no-command-injection",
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
    propagators: &[("path", "join")],
    sanitizers: &[],
    sinks: &[
        ("", "exec"),
        ("", "execSync"),
        ("", "spawn"),
        ("", "spawnSync"),
        ("cp", "exec"),
        ("cp", "execSync"),
        ("cp", "spawn"),
        ("cp", "spawnSync"),
        ("child_process", "exec"),
        ("child_process", "execSync"),
        ("child_process", "spawn"),
        ("child_process", "spawnSync"),
    ],
    sink_arg_index: 0,
    anchored_concat_clean: false,
};

/// no-command-injection：外部可控输入未验证抵达 shell 执行 sink。
/// span = sink 调用表达式；pathEvents = source→…→sink 证据链（链头 = 实际 source 形态）。
pub(crate) struct NoCommandInjection;

impl EngineRule for NoCommandInjection {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-command-injection"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &COMMAND_INJECTION_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "error",
                message: format!(
                    "Untrusted input from {} reaches {}.{} without validation; use an allowlist or execFile with argument arrays. (no-command-injection)",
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
