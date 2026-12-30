//! no-path-traversal（CWE-22 路径穿越）：外部可控文件名未消毒抵达 fs 读写 sink。
//! span = sink 调用表达式；pathEvents = source→…→sink 证据链。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

/// no-path-traversal 函数表（M2-DR5 注册表 v0；O1a 绑定感知）：
/// readdir 是 source 不是 sink（spike ⑤ 教训 #1）；validate() 在登记期做交叠校验。
/// O1a 边界（falsePositives 口径）：需 import/require 绑定到 node:fs/fs（含
/// `fs/promises`/`fs.promises.*`）；动态绑定、本地 `./fs`、fs-extra、嵌套 require
/// 解构与跨文件传播不报。
pub(crate) const PATH_TRAVERSAL_TABLES: TaintTables = TaintTables {
    name: "no-path-traversal",
    sources: &[("fs", "readdirSync")],
    member_sources: &[],
    propagators: &[("path", "join")],
    sanitizers: &[
        ("path", "basename"),
        ("", "parseInt"),
        ("", "parseFloat"),
        ("", "Number"),
    ],
    sinks: &[
        ("fs", "readFileSync"),
        ("fs", "readFile"),
        ("fs", "writeFileSync"),
        ("fs", "writeFile"),
        ("fs", "appendFileSync"),
        ("fs", "appendFile"),
    ],
    sink_arg_index: 0,
    anchored_concat_clean: false,
    global_calls: &["parseInt", "parseFloat", "Number"],
    global_objects: &[],
    options_url_keys: false,
};

pub(super) fn message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted filename from {}.{} reaches {}.{} without sanitization; validate against an allowlist or wrap with path.basename. (no-path-traversal)",
        PATH_TRAVERSAL_TABLES.sources[0].0,
        PATH_TRAVERSAL_TABLES.sources[0].1,
        hit.func.0,
        hit.func.1,
    )
}

pub(crate) struct NoPathTraversal;

impl EngineRule for NoPathTraversal {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-path-traversal"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &PATH_TRAVERSAL_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "error",
                message: message(&hit),
                span: hit.span,
                path_events: hit.events,
            })
            .collect()
    }
}
