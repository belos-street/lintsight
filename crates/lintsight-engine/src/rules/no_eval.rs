//! no-eval（T2.1 联通验证规则，CWE-95 动态代码执行）：
//! oxlint 内置 no-eval 属 restriction 类未默认启用 → 语料零双报。
//! span = 整个 CallExpression（保持 T2.1 口径）。

use oxc_ast::AstKind;

use super::{EngineRule, RawDiag};
use crate::context::FileContext;

pub(crate) struct NoEval;

impl EngineRule for NoEval {
    fn id(&self) -> &'static str {
        "lintsight-engine/no-eval"
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        let mut out = Vec::new();
        for node in ctx.semantic().nodes().iter() {
            if let AstKind::CallExpression(call) = node.kind() {
                if let oxc_ast::ast::Expression::Identifier(ident) = &call.callee {
                    if ident.name == "eval" {
                        out.push(RawDiag {
                            rule_id: self.id(),
                            severity: "error",
                            message: "eval() allows arbitrary code execution; use safer alternatives. (no-eval)".into(),
                            span: call.span,
                            path_events: Vec::new(),
                        });
                    }
                }
            }
        }
        out
    }
}
