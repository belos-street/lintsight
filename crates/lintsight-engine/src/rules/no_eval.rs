//! no-eval（T2.1 联通验证规则，CWE-95 动态代码执行）：
//! oxlint 内置 no-eval 属 restriction 类未默认启用 → 语料零双报。
//! 覆盖 eval() / Function() / new Function()（动态代码构造入口）；span = 整个调用/构造表达式。

use oxc_ast::ast::Expression;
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
            match node.kind() {
                AstKind::CallExpression(call) => {
                    if let Expression::Identifier(ident) = &call.callee {
                        let message = if ident.name == "eval" {
                            Some("eval() allows arbitrary code execution; use safer alternatives. (no-eval)")
                        } else if ident.name == "Function" {
                            Some("Function() allows arbitrary code execution; use safer alternatives. (no-eval)")
                        } else {
                            None
                        };
                        if let Some(message) = message {
                            out.push(RawDiag {
                                rule_id: self.id(),
                                severity: "error",
                                message: message.into(),
                                span: call.span,
                                path_events: Vec::new(),
                            });
                        }
                    }
                }
                AstKind::NewExpression(ne) => {
                    if let Expression::Identifier(ident) = &ne.callee {
                        if ident.name == "Function" {
                            out.push(RawDiag {
                                rule_id: self.id(),
                                severity: "error",
                                message: "Function() allows arbitrary code execution; use safer alternatives. (no-eval)".into(),
                                span: ne.span,
                                path_events: Vec::new(),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }
}
