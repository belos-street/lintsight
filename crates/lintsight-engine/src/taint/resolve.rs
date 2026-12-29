//! 绑定感知解析（O1a）：import/require 绑定、框架参数角色、模块/全局目标解析。
//!
//! 不含规则 id；校验失败一律返回 None（strict：漏报优于误报）。

use std::collections::BTreeMap;

use oxc_ast::ast::{CallExpression, Expression, IdentifierReference};
use oxc_syntax::symbol::SymbolId;

use super::TaintTables;
use crate::context::{FileContext, ImportBinding, ImportedName, ModuleKind, ModuleRef, ParamDecl};

/// map 家族迭代方法：回调逐元素调用 → 回调参数继承容器污染（v0 补齐④）
pub(crate) const CALLBACK_ITER_METHODS: &[&str] = &["map", "forEach", "filter", "flatMap"];

/// options 对象的 URL 语义键（v0 补齐③）
pub(crate) const URL_KEYS: &[&str] = &["url", "uri", "baseURL", "hostname"];

/// 请求作用域解构语义名（框架字段集合；仅解构参数角色使用）
pub(crate) const REQUEST_SCOPE_NAMES: &[&str] = &["query", "body", "params", "headers", "cookies"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FrameworkRole {
    Request,
    Response,
    Context,
    RequestField,
}

impl FrameworkRole {
    pub(crate) fn aliases(self) -> &'static [&'static str] {
        match self {
            FrameworkRole::Request => &["req", "request"],
            FrameworkRole::Response => &["res", "response"],
            FrameworkRole::Context => &["ctx", "c"],
            FrameworkRole::RequestField => &[],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParamBinding {
    pub(crate) symbol: SymbolId,
    pub(crate) role: FrameworkRole,
    pub(crate) member_path: Vec<String>,
}

#[derive(Debug, Default)]
pub(crate) struct FrameworkIndex {
    params: BTreeMap<u32, ParamBinding>,
}

impl FrameworkIndex {
    pub(crate) fn build(ctx: &FileContext) -> Self {
        let mut params = BTreeMap::new();
        for decl in ctx.param_decls() {
            if let Some(role) = classify_role(ctx, decl) {
                params.insert(
                    decl.symbol.index() as u32,
                    ParamBinding {
                        symbol: decl.symbol,
                        role,
                        member_path: decl.pattern_path.clone(),
                    },
                );
            }
        }
        Self { params }
    }

    pub(crate) fn binding_of(&self, sym: SymbolId) -> Option<&ParamBinding> {
        self.params.get(&(sym.index() as u32))
    }
}

fn classify_role(ctx: &FileContext, decl: &ParamDecl) -> Option<FrameworkRole> {
    if decl.is_rest {
        return None;
    }
    if !decl.pattern_path.is_empty() {
        let first = decl.pattern_path.first()?;
        if REQUEST_SCOPE_NAMES.contains(&first.as_str()) {
            return Some(FrameworkRole::RequestField);
        }
        return None;
    }
    // 可识别类型注解优先；未识别/缺省时按参数名集合回退（含 req: any 等常见写法）。
    if let Some(type_name) = decl.type_name.as_deref() {
        match type_name {
            "Request" => return Some(FrameworkRole::Request),
            "Response" => return Some(FrameworkRole::Response),
            "Context" => return Some(FrameworkRole::Context),
            _ => {}
        }
    }
    let name = ctx.semantic().scoping().symbol_name(decl.symbol);
    match name {
        "req" | "request" => Some(FrameworkRole::Request),
        "res" | "response" => Some(FrameworkRole::Response),
        "ctx" | "c" => Some(FrameworkRole::Context),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ResolvedTarget {
    ModuleCall {
        module: ModuleRef,
        export: String,
    },
    ModuleDefaultCall {
        module: ModuleRef,
    },
    GlobalCall {
        name: String,
    },
    GlobalMember {
        object: String,
        member: String,
    },
    FrameworkMember {
        role: FrameworkRole,
        root: String,
        member: String,
    },
}

fn require_literal<'a>(ctx: &FileContext<'a>, call: &'a CallExpression<'a>) -> Option<&'a str> {
    let Expression::Identifier(callee) = &call.callee else {
        return None;
    };
    if callee.name != "require" {
        return None;
    }
    if ctx.sym_of_ref(callee.reference_id()).is_some() {
        return None;
    }
    match call.arguments.first().and_then(|a| a.as_expression()) {
        Some(Expression::StringLiteral(s)) => Some(s.value.as_str()),
        _ => None,
    }
}

fn static_member_chain<'a>(
    expr: &'a Expression<'a>,
) -> Option<(&'a IdentifierReference<'a>, Vec<&'a str>)> {
    let mut props: Vec<&'a str> = Vec::new();
    let mut cur = expr;
    loop {
        match cur {
            Expression::StaticMemberExpression(m) => {
                props.push(m.property.name.as_str());
                cur = &m.object;
            }
            Expression::Identifier(id) => {
                props.reverse();
                return Some((id, props));
            }
            _ => return None,
        }
    }
}

fn module_member_export<'a>(module: &ModuleRef, props: &[&'a str]) -> Option<&'a str> {
    match props {
        [single] => Some(*single),
        // fs.promises.readFile → fs.readFile（仅 fs 模块的 promises 子命名空间）
        ["promises", export]
            if module.kind == ModuleKind::NodeBuiltin && module.canonical == "fs" =>
        {
            Some(*export)
        }
        _ => None,
    }
}

fn resolve_ident_call(ctx: &FileContext, ident: &IdentifierReference) -> Option<ResolvedTarget> {
    if let Some(sym) = ctx.sym_of_ref(ident.reference_id()) {
        let Some(binding) = ctx.import_binding(sym) else {
            return None; // 局部函数/变量/参数调用
        };
        if binding.local != sym || binding.type_only || !binding.module.is_matchable() {
            return None;
        }
        return match &binding.imported {
            ImportedName::Named(export) => Some(ResolvedTarget::ModuleCall {
                module: binding.module.clone(),
                export: export.clone(),
            }),
            ImportedName::Default => Some(ResolvedTarget::ModuleDefaultCall {
                module: binding.module.clone(),
            }),
            ImportedName::Namespace => None,
        };
    }
    Some(ResolvedTarget::GlobalCall {
        name: ident.name.to_string(),
    })
}

fn resolve_import_member_call(binding: &ImportBinding, props: &[&str]) -> Option<ResolvedTarget> {
    if binding.type_only || !binding.module.is_matchable() {
        return None;
    }
    match binding.imported {
        ImportedName::Default | ImportedName::Namespace => {
            let export = module_member_export(&binding.module, props)?;
            Some(ResolvedTarget::ModuleCall {
                module: binding.module.clone(),
                export: export.to_string(),
            })
        }
        ImportedName::Named(_) => None,
    }
}

fn resolve_framework_member_call(
    binding: &ParamBinding,
    root: &str,
    props: &[&str],
) -> Option<ResolvedTarget> {
    match binding.role {
        FrameworkRole::Request => match props {
            [member] => Some(ResolvedTarget::FrameworkMember {
                role: FrameworkRole::Request,
                root: root.to_string(),
                member: (*member).to_string(),
            }),
            _ => None,
        },
        FrameworkRole::Response => match props {
            [member] => Some(ResolvedTarget::FrameworkMember {
                role: FrameworkRole::Response,
                root: root.to_string(),
                member: (*member).to_string(),
            }),
            _ => None,
        },
        FrameworkRole::Context => match props {
            [member] => Some(ResolvedTarget::FrameworkMember {
                role: FrameworkRole::Context,
                root: root.to_string(),
                member: (*member).to_string(),
            }),
            // Hono `c.req.query(...)`：root 保留命中相邻段对原文 `req.query`
            ["req", member] => Some(ResolvedTarget::FrameworkMember {
                role: FrameworkRole::Request,
                root: "req".to_string(),
                member: (*member).to_string(),
            }),
            _ => None,
        },
        FrameworkRole::RequestField => None,
    }
}

pub(crate) fn resolve_call_target<'a>(
    ctx: &FileContext<'a>,
    framework: &FrameworkIndex,
    expr: &'a Expression<'a>,
) -> Option<ResolvedTarget> {
    match expr {
        Expression::Identifier(ident) => resolve_ident_call(ctx, ident),
        Expression::StaticMemberExpression(_) => {
            // require('literal').member 直接成员调用（仅字面量且 require 未被遮蔽）
            if let Expression::StaticMemberExpression(m) = expr {
                if let Expression::CallExpression(call) = &m.object {
                    let spec = require_literal(ctx, call)?;
                    let module = ctx.module_ref(spec);
                    if !module.is_matchable() {
                        return None;
                    }
                    return Some(ResolvedTarget::ModuleCall {
                        module,
                        export: m.property.name.to_string(),
                    });
                }
            }
            let (root, props) = static_member_chain(expr)?;
            if props.is_empty() {
                return None;
            }
            if let Some(sym) = ctx.sym_of_ref(root.reference_id()) {
                if let Some(binding) = ctx.import_binding(sym) {
                    return resolve_import_member_call(binding, &props);
                }
                if let Some(binding) = framework.binding_of(sym) {
                    return resolve_framework_member_call(binding, root.name.as_str(), &props);
                }
                return None;
            }
            // 未解析全局对象成员：由 TaintTables.global_objects 白名单门控（如 Object.assign）
            match props.as_slice() {
                [member] => Some(ResolvedTarget::GlobalMember {
                    object: root.name.to_string(),
                    member: (*member).to_string(),
                }),
                _ => None,
            }
        }
        _ => None,
    }
}

pub(crate) fn resolve_member_source<'a>(
    ctx: &FileContext<'a>,
    framework: &FrameworkIndex,
    expr: &'a Expression<'a>,
    tables: &TaintTables,
) -> Option<(String, String)> {
    if !matches!(expr, Expression::StaticMemberExpression(_)) {
        return None;
    }
    let (root, props) = static_member_chain(expr)?;
    let first_prop = *props.first()?;
    let sym = ctx.sym_of_ref(root.reference_id())?;
    let binding = framework.binding_of(sym)?;
    match binding.role {
        FrameworkRole::Request => {
            if tables.framework_source_member(FrameworkRole::Request, first_prop) {
                Some((root.name.to_string(), first_prop.to_string()))
            } else {
                None
            }
        }
        FrameworkRole::Context => {
            if let ["req", field] = props.as_slice() {
                if tables.framework_source_member(FrameworkRole::Request, field) {
                    return Some(("req".to_string(), (*field).to_string()));
                }
                return None;
            }
            if tables.framework_source_member(FrameworkRole::Context, first_prop) {
                Some((root.name.to_string(), first_prop.to_string()))
            } else {
                None
            }
        }
        FrameworkRole::RequestField => {
            if !binding.member_path.is_empty() && !tables.member_sources.is_empty() {
                Some((root.name.to_string(), first_prop.to_string()))
            } else {
                None
            }
        }
        FrameworkRole::Response => None,
    }
}
