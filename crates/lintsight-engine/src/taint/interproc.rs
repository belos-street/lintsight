//! O1c 跨文件 taint 摘要与调用解析（v0）。
//!
//! 范围（保守，漏报优于误报）：
//! - 仅静态可解析的本模块 import/require 绑定（ESM named/default/namespace、CJS 字面量 require 解构）；
//! - 仅顶层具名/默认导出函数（function 声明、const arrow/function）；支持 `export { local as alias }`；
//! - 未解析别名/动态 import/对象方法/高阶函数/回调跨文件/模块 re-export 不在 v0（re-export 由上层 alias 解析）；
//! - 摘要参数按位置 marker（0-based）符号化：返回值/ sink 效果携带 marker，调用点用实参污点替换；
//! - 过程内表达式求值/字段敏感/sanitizer/局部函数/callback 复用 `taint::eval::Analyzer`。

use std::collections::{BTreeMap, BTreeSet};

use oxc_ast::ast::{
    ArrowFunctionBody, BindingPattern, CallExpression, Declaration, ExportDefaultDeclarationKind,
    Expression, ModuleExportName,
};
// (ExportDeclaration/ExportNamedDeclaration 通过 AstKind 匹配)
use oxc_ast::AstKind;
use oxc_span::{GetSpan, Span};
use oxc_syntax::symbol::SymbolId;

use super::eval::Analyzer;
use super::state::{normalize_facts, BlockState, FieldPath, TaintFact, TaintValue};
use super::{InterprocEnv, SinkHit, TaintTables};
use crate::analysis::graph::strip_extension;
use crate::context::{FileContext, ImportedName, ModuleKind};
use crate::protocol::PathEvent;

const PARAM_MARKER_PREFIX: &str = "\u{0}lintsight-param:";

fn param_marker(idx: usize) -> PathEvent {
    PathEvent {
        kind: "propagation",
        node: format!("{PARAM_MARKER_PREFIX}{idx}"),
        offset: 0,
        line: 0,
        column: 0,
        file: None,
    }
}

pub(crate) fn parse_param_marker(ev: &PathEvent) -> Option<usize> {
    ev.node.strip_prefix(PARAM_MARKER_PREFIX)?.parse().ok()
}

/// 单文件跨文件分析所需的轻量元数据（Stage 1 产出；owned，arena 释放后可用）
#[derive(Debug, Clone, Default)]
pub(crate) struct FileInterprocInfo {
    pub module_key: String,
    /// 本地直接导出名（export function / const / default / export { local as alias }；不含 re-export）
    pub exports: BTreeSet<String>,
    pub reexports: Vec<ReexportInfo>,
    pub imported_calls: BTreeSet<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ReexportInfo {
    pub target: String,
    /// Some(imported_name) = export { imported as exported } from target；
    /// None = export * from target（exported 为 "*"）
    pub imported: Option<String>,
    pub exported: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SummarySink {
    pub file: String,
    pub func: (String, String),
    pub span: Span,
    pub events: Vec<PathEvent>,
    pub line: u32,
    pub column: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct FunctionSummary {
    pub file: String,
    pub export_name: String,
    pub returns: Vec<TaintFact>,
    pub sinks: Vec<SummarySink>,
}

fn module_key(module: &crate::context::ModuleRef) -> Option<String> {
    if module.kind != ModuleKind::Local {
        return None;
    }
    Some(strip_extension(&module.canonical))
}

/// 解析调用目标：本地模块 import 绑定 → (module_key, export_name)
pub(crate) fn resolve_import_call_key(
    ctx: &FileContext,
    call: &CallExpression,
) -> Option<(String, String)> {
    match &call.callee {
        Expression::Identifier(ident) => {
            let sym = ctx.sym_of_ref(ident.reference_id())?;
            let binding = ctx.import_binding(sym)?;
            if binding.type_only {
                return None;
            }
            let module = module_key(&binding.module)?;
            match &binding.imported {
                ImportedName::Named(export) => Some((module, export.clone())),
                ImportedName::Default => Some((module, "default".to_string())),
                ImportedName::Namespace => None,
            }
        }
        Expression::StaticMemberExpression(m) => {
            let Expression::Identifier(root) = &m.object else {
                return None;
            };
            let sym = ctx.sym_of_ref(root.reference_id())?;
            let binding = ctx.import_binding(sym)?;
            if binding.type_only || binding.module.kind != ModuleKind::Local {
                return None;
            }
            match binding.imported {
                ImportedName::Namespace => {
                    let module = module_key(&binding.module)?;
                    Some((module, m.property.name.to_string()))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

pub(crate) fn collect_file_info(ctx: &FileContext) -> FileInterprocInfo {
    let mut info = FileInterprocInfo {
        module_key: strip_extension(ctx.rel_path()),
        ..Default::default()
    };
    for node in ctx.semantic().nodes().iter() {
        match node.kind() {
            AstKind::CallExpression(call) => {
                if let Some(key) = resolve_import_call_key(ctx, call) {
                    info.imported_calls.insert(key);
                }
            }
            AstKind::ExportDeclaration(decl) => match &decl.declaration {
                Declaration::FunctionDeclaration(func) => {
                    if let Some(id) = &func.id {
                        info.exports.insert(id.name.to_string());
                    }
                }
                Declaration::VariableDeclaration(vd) => {
                    for d in &vd.declarations {
                        if let BindingPattern::BindingIdentifier(bi) = &d.id {
                            info.exports.insert(bi.name.to_string());
                        }
                    }
                }
                _ => {}
            },
            AstKind::ExportDefaultDeclaration(_) => {
                info.exports.insert("default".to_string());
            }
            AstKind::ExportNamedDeclaration(decl) => {
                if !decl.export_kind.is_type() {
                    for spec in &decl.specifiers {
                        if spec.export_kind.is_type() {
                            continue;
                        }
                        if let Some(exported) = export_name_str(&spec.exported) {
                            info.exports.insert(exported);
                        }
                    }
                }
            }
            AstKind::ExportFromDeclaration(decl) => {
                let Some(target) = module_key(&ctx.module_ref(decl.source.value.as_str())) else {
                    continue;
                };
                if decl.export_kind.is_type() {
                    continue;
                }
                for spec in &decl.specifiers {
                    if spec.export_kind.is_type() {
                        continue;
                    }
                    let Some(imported) = export_name_str(&spec.local) else {
                        continue;
                    };
                    let Some(exported) = export_name_str(&spec.exported) else {
                        continue;
                    };
                    info.reexports.push(ReexportInfo {
                        target: target.clone(),
                        imported: Some(imported),
                        exported,
                    });
                }
            }
            AstKind::ExportAllDeclaration(decl) => {
                if decl.export_kind.is_type() || decl.exported.is_some() {
                    continue; // `export * as ns` 非函数直出，v0 保守跳过
                }
                let Some(target) = module_key(&ctx.module_ref(decl.source.value.as_str())) else {
                    continue;
                };
                info.reexports.push(ReexportInfo {
                    target,
                    imported: None,
                    exported: "*".to_string(),
                });
            }
            _ => {}
        }
    }
    info
}

fn export_name_str(name: &ModuleExportName) -> Option<String> {
    match name {
        ModuleExportName::IdentifierName(i) => Some(i.name.to_string()),
        ModuleExportName::IdentifierReference(i) => Some(i.name.to_string()),
        ModuleExportName::StringLiteral(s) => Some(s.value.to_string()),
    }
}

/// 顶层绑定名 → 函数/箭头函数 AST 节点 index（LocalFunctionIndex 已覆盖声明/const 箭头）
fn top_level_functions(ctx: &FileContext) -> BTreeMap<String, u32> {
    let scoping = ctx.semantic().scoping();
    let root = scoping.root_scope_id();
    let mut out = BTreeMap::new();
    for (name, sym) in scoping.get_bindings(root).iter() {
        if let Some(node) = ctx.local_functions().node_of(*sym) {
            out.insert(name.as_str().to_string(), node);
        }
    }
    out
}

fn function_nodes_by_span(ctx: &FileContext) -> BTreeMap<(u32, u32), u32> {
    let mut out = BTreeMap::new();
    for (nid, node) in ctx.semantic().nodes().iter_enumerated() {
        match node.kind() {
            AstKind::Function(func) => {
                out.insert((func.span.start, func.span.end), nid.index() as u32);
            }
            AstKind::ArrowFunctionExpression(arrow) => {
                out.insert((arrow.span.start, arrow.span.end), nid.index() as u32);
            }
            _ => {}
        }
    }
    out
}

fn exported_function_nodes(ctx: &FileContext) -> BTreeMap<String, u32> {
    let top_fns = top_level_functions(ctx);
    let by_span = function_nodes_by_span(ctx);
    let mut out = BTreeMap::new();
    for node in ctx.semantic().nodes().iter() {
        match node.kind() {
            AstKind::ExportDeclaration(decl) => match &decl.declaration {
                Declaration::FunctionDeclaration(func) => {
                    if let Some(id) = &func.id {
                        if let Some(&idx) = by_span.get(&(func.span.start, func.span.end)) {
                            out.insert(id.name.to_string(), idx);
                        }
                    }
                }
                Declaration::VariableDeclaration(vd) => {
                    for d in &vd.declarations {
                        let Some(init) = &d.init else {
                            continue;
                        };
                        if !matches!(
                            init,
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        ) {
                            continue;
                        }
                        let BindingPattern::BindingIdentifier(bi) = &d.id else {
                            continue;
                        };
                        if let Some(&idx) = by_span.get(&(init.span().start, init.span().end)) {
                            out.insert(bi.name.to_string(), idx);
                        }
                    }
                }
                _ => {}
            },
            AstKind::ExportNamedDeclaration(decl) => {
                for spec in &decl.specifiers {
                    let Some(local) = export_name_str(&spec.local) else {
                        continue;
                    };
                    let Some(exported) = export_name_str(&spec.exported) else {
                        continue;
                    };
                    if let Some(&idx) = top_fns.get(&local) {
                        out.insert(exported, idx);
                    }
                }
            }
            AstKind::ExportDefaultDeclaration(decl) => {
                let target = match &decl.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(func) => {
                        by_span.get(&(func.span.start, func.span.end)).copied()
                    }
                    ExportDefaultDeclarationKind::FunctionExpression(func) => {
                        by_span.get(&(func.span.start, func.span.end)).copied()
                    }
                    ExportDefaultDeclarationKind::ArrowFunctionExpression(arrow) => {
                        by_span.get(&(arrow.span.start, arrow.span.end)).copied()
                    }
                    ExportDefaultDeclarationKind::Identifier(ident) => {
                        top_fns.get(ident.name.as_str()).copied()
                    }
                    _ => None,
                };
                if let Some(idx) = target {
                    out.insert("default".to_string(), idx);
                }
            }
            _ => {}
        }
    }
    out
}

fn param_symbol(pattern: &BindingPattern) -> Option<SymbolId> {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => bi.symbol_id.get(),
        BindingPattern::AssignmentPattern(ap) => param_symbol(&ap.left),
        _ => None,
    }
}

fn nested_function_spans(ctx: &FileContext, fn_span: Span, body_span: Span) -> Vec<(u32, u32)> {
    let mut spans = Vec::new();
    for node in ctx.semantic().nodes().iter() {
        match node.kind() {
            AstKind::Function(func)
                if (func.span.start, func.span.end) != (fn_span.start, fn_span.end)
                    && func.span.start >= body_span.start
                    && func.span.end <= body_span.end =>
            {
                spans.push((func.span.start, func.span.end));
            }
            AstKind::ArrowFunctionExpression(arrow)
                if (arrow.span.start, arrow.span.end) != (fn_span.start, fn_span.end)
                    && arrow.span.start >= body_span.start
                    && arrow.span.end <= body_span.end =>
            {
                spans.push((arrow.span.start, arrow.span.end));
            }
            _ => {}
        }
    }
    spans.sort_unstable();
    spans
}

fn body_nodes_excluding_nested(ctx: &FileContext, fn_span: Span, body_span: Span) -> Vec<u32> {
    let nested = nested_function_spans(ctx, fn_span, body_span);
    ctx.nodes_in_span(body_span)
        .into_iter()
        .filter(|nid| {
            let span = ctx.kind_of(*nid).span();
            !nested
                .iter()
                .any(|(s, e)| span.start >= *s && span.end <= *e)
        })
        .collect()
}

fn shape_local_events(ctx: &FileContext, rel_path: &str, events: &mut [PathEvent]) {
    for ev in events {
        if parse_param_marker(ev).is_some() {
            ev.file = None;
            ev.line = 0;
            ev.column = 0;
            continue;
        }
        if ev.file.is_none() {
            let (l, c) = ctx.line_col(ev.offset);
            ev.line = l;
            ev.column = c;
            ev.file = Some(rel_path.to_string());
        }
    }
}

fn summarize_function(
    ctx: &FileContext,
    tables: &TaintTables,
    env: &InterprocEnv,
    export_name: &str,
    node_idx: u32,
) -> Option<FunctionSummary> {
    let rel_path = ctx.rel_path();
    let (params, body_kind): (Vec<Option<SymbolId>>, FunctionBodyKind<'_>) =
        match ctx.kind_of(node_idx) {
            AstKind::Function(func) => {
                let body = func.body.as_ref()?;
                let params = func
                    .params
                    .items
                    .iter()
                    .map(|p| param_symbol(&p.pattern))
                    .collect();
                (params, FunctionBodyKind::Block(func.span, body.span()))
            }
            AstKind::ArrowFunctionExpression(arrow) => {
                let params = arrow
                    .params
                    .items
                    .iter()
                    .map(|p| param_symbol(&p.pattern))
                    .collect();
                if let Some(expr) = arrow.body.as_expression() {
                    (params, FunctionBodyKind::Expr(expr.span(), expr))
                } else if let ArrowFunctionBody::FunctionBody(body) = &arrow.body {
                    (params, FunctionBodyKind::Block(arrow.span, body.span()))
                } else {
                    return None;
                }
            }
            _ => return None,
        };

    let mut state = BlockState::default();
    for (idx, sym) in params.iter().enumerate() {
        if let Some(sym) = sym {
            state.taint_at(*sym, FieldPath::whole(), vec![param_marker(idx)]);
        }
    }
    let mut analyzer = Analyzer {
        ctx,
        tables,
        framework: ctx.framework(),
        local_fns: ctx.local_functions(),
        call_depth: 0,
        callback_depth: 0,
        processed_local_calls: std::collections::BTreeSet::new(),
        hits: Vec::new(),
        interproc: Some(env),
    };

    let mut returns: Vec<TaintFact> = Vec::new();
    match body_kind {
        FunctionBodyKind::Expr(span, expr) => {
            let mut side = Vec::new();
            let facts = analyzer.eval(expr, &mut state, &mut side);
            // 注：内部 source 返回事实无条件传播（不受调用方实参清洁性约束），
            // 沿用 O1a 框架参数名角色语义；跨文件边界记录在 design-m4 §6 falsePositives。
            for mut fact in facts {
                shape_local_events(ctx, rel_path, &mut fact.chain);
                let (l, c) = ctx.line_col(span.start);
                fact.chain.push(PathEvent {
                    kind: "propagation",
                    node: format!("return {export_name}"),
                    offset: span.start,
                    line: l,
                    column: c,
                    file: Some(rel_path.to_string()),
                });
                returns.push(fact);
            }
        }
        FunctionBodyKind::Block(fn_span, body_span) => {
            for nid in body_nodes_excluding_nested(ctx, fn_span, body_span) {
                match ctx.kind_of(nid) {
                    AstKind::ReturnStatement(ret) => {
                        let Some(arg) = &ret.argument else {
                            continue;
                        };
                        let mut side = Vec::new();
                        let facts = analyzer.eval(arg, &mut state, &mut side);
                        for mut fact in facts {
                            shape_local_events(ctx, rel_path, &mut fact.chain);
                            let (l, c) = ctx.line_col(ret.span.start);
                            fact.chain.push(PathEvent {
                                kind: "propagation",
                                node: format!("return {export_name}"),
                                offset: ret.span.start,
                                line: l,
                                column: c,
                                file: Some(rel_path.to_string()),
                            });
                            returns.push(fact);
                        }
                    }
                    _ => analyzer.process_node(nid, &mut state),
                }
            }
        }
    }
    // 去重（同 path+chain 只保留首次）并保持确定性
    let mut returns_dedup: Vec<TaintFact> = Vec::new();
    for fact in returns {
        if fact.chain.is_empty() {
            continue;
        }
        if !returns_dedup.contains(&fact) {
            returns_dedup.push(fact);
        }
    }

    let mut sinks: Vec<SummarySink> = Vec::new();
    for mut hit in analyzer.hits.drain(..) {
        // 仅保留依赖本函数参数的 sink 效果（内部 source 的 sink 已由过程内规则报告）
        if !hit.events.iter().any(|ev| parse_param_marker(ev).is_some()) {
            continue;
        }
        shape_local_events(ctx, rel_path, &mut hit.events);
        let (hit_line, hit_col) = match (hit.line, hit.column) {
            (Some(l), Some(c)) => (l, c),
            _ => ctx.line_col(hit.span.start),
        };
        let sink = SummarySink {
            file: hit.file.clone().unwrap_or_else(|| rel_path.to_string()),
            func: hit.func,
            span: hit.span,
            events: hit.events,
            line: hit_line,
            column: hit_col,
        };
        if !sinks.contains(&sink) {
            sinks.push(sink);
        }
    }

    Some(FunctionSummary {
        file: rel_path.to_string(),
        export_name: export_name.to_string(),
        returns: returns_dedup,
        sinks,
    })
}

enum FunctionBodyKind<'a> {
    Block(Span, Span),
    Expr(Span, &'a Expression<'a>),
}

/// 复算某文件指定导出函数摘要（fixpoint 每轮调用；解析失败/未导出函数返回空 map）
pub(crate) fn summarize_exports_in_context(
    ctx: &FileContext,
    tables: &TaintTables,
    env: &InterprocEnv,
    export_names: &[String],
) -> BTreeMap<String, FunctionSummary> {
    let nodes = exported_function_nodes(ctx);
    let mut out = BTreeMap::new();
    for name in export_names {
        let Some(&node_idx) = nodes.get(name) else {
            continue;
        };
        if let Some(summary) = summarize_function(ctx, tables, env, name, node_idx) {
            out.insert(name.clone(), summary);
        }
    }
    out
}

/// 单文件跨文件分析：运行带 summary 的 taint 引擎，返回所有命中（含跨文件标记）
pub(crate) fn run_with_interproc(
    ctx: &FileContext,
    tables: &TaintTables,
    env: &InterprocEnv,
) -> Vec<SinkHit> {
    super::run_with_interproc(ctx, tables, env)
}

pub(crate) fn instantiate_return_facts(fact: &TaintFact, args: &[TaintValue]) -> TaintValue {
    let markers: Vec<usize> = fact.chain.iter().filter_map(parse_param_marker).collect();
    if markers.is_empty() {
        return vec![fact.clone()];
    }
    let unique: BTreeSet<usize> = markers.iter().copied().collect();
    let mut out: Vec<TaintFact> = Vec::new();
    if unique.len() == 1 {
        let idx = *unique.iter().next().unwrap();
        let Some(arg_facts) = args.get(idx) else {
            return Vec::new();
        };
        for arg in arg_facts {
            if arg.chain.is_empty() {
                continue;
            }
            let mut chain = Vec::new();
            for ev in &fact.chain {
                if parse_param_marker(ev).is_some() {
                    chain.extend(arg.chain.iter().cloned());
                } else {
                    chain.push(ev.clone());
                }
            }
            if chain.is_empty() {
                continue;
            }
            let path = if fact.path.is_whole() {
                arg.path.clone()
            } else {
                fact.path.clone()
            };
            out.push(TaintFact { path, chain });
        }
    } else {
        let mut chain = Vec::new();
        for ev in &fact.chain {
            if let Some(idx) = parse_param_marker(ev) {
                if let Some(arg_facts) = args.get(idx) {
                    for arg in arg_facts {
                        chain.extend(arg.chain.iter().cloned());
                    }
                }
            } else {
                chain.push(ev.clone());
            }
        }
        if !chain.is_empty() {
            out.push(TaintFact {
                path: fact.path.clone(),
                chain,
            });
        }
    }
    normalize_facts(out)
}

pub(crate) fn instantiate_sink_chain(
    events: &[PathEvent],
    args: &[TaintValue],
    call_event: PathEvent,
) -> Option<Vec<PathEvent>> {
    let mut out = Vec::new();
    let mut had_marker = false;
    let mut substituted = false;
    let mut call_inserted = false;
    for ev in events {
        if let Some(idx) = parse_param_marker(ev) {
            had_marker = true;
            if let Some(arg_facts) = args.get(idx) {
                for arg in arg_facts {
                    if !arg.chain.is_empty() {
                        out.extend(arg.chain.iter().cloned());
                        substituted = true;
                    }
                }
            }
            // 调用点事件插在实参污点链之后、摘要内部传播/ sink 事件之前（时序可读）
            if !call_inserted {
                out.push(call_event.clone());
                call_inserted = true;
            }
        } else {
            out.push(ev.clone());
        }
    }
    if had_marker && !substituted {
        return None;
    }
    if !call_inserted {
        out.push(call_event);
    }
    Some(out)
}
