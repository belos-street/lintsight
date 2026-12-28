//! no-prototype-pollution-merge（CWE-1321，FR-303 硬门槛第 3 条，taint 版接管
//! M1 no-prototype-pollution-syntax 的动态合并面）：
//! 外部可控对象（req.body 等，攻击者可控 `__proto__`/`constructor` 键）流入
//! Object.assign / lodash merge·defaultsDeep·set 的合并目标——sink 污染点在
//! 第二参数（sink_arg_index=1）。与 M1 语法版分工：语法版抓字面量 `__proto__`
//! 键（确定性、不依赖污染源），本条抓动态可控源（互补不重叠，不登记 supersedes）。

use super::super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::taint::TaintTables;

pub(crate) const PROTO_POLLUTION_TABLES: TaintTables = TaintTables {
    name: "no-prototype-pollution-merge",
    sources: &[],
    member_sources: &[
        ("req", "body"),
        ("req", "query"),
        ("req", "params"),
        ("request", "body"),
        ("request", "query"),
        ("ctx", "request"),
    ],
    propagators: &[],
    sanitizers: &[],
    sinks: &[
        ("Object", "assign"),
        ("lodash", "merge"),
        ("lodash", "mergeWith"),
        ("lodash", "defaultsDeep"),
        ("lodash", "set"),
        ("_", "merge"),
        ("_", "mergeWith"),
        ("_", "defaultsDeep"),
        ("_", "set"),
    ],
    sink_arg_index: 1,
    anchored_concat_clean: false,
};

/// no-prototype-pollution-merge：可控源流入合并/深写目标，攻击者可借
/// `__proto__` 键污染原型链。span = 合并调用表达式。
pub(crate) struct NoPrototypePollutionMerge;

impl EngineRule for NoPrototypePollutionMerge {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-prototype-pollution-merge"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::taint::run(ctx, &PROTO_POLLUTION_TABLES)
            .into_iter()
            .map(|hit| RawDiag {
                rule_id: self.id(),
                severity: "error",
                message: format!(
                    "Untrusted input from {} reaches {}.{} as a merge source; attacker-controlled `__proto__`/`constructor` keys can pollute the prototype chain. Freeze the target or copy only allowlisted keys. (no-prototype-pollution-merge)",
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
