//! O1a 绑定索引（context IR 层）：ESM/CJS 绑定、模块归一、语言级参数事实。
//!
//! - ESM `import`（named/default/namespace/type-only）、`export ... from`、`require('literal')`
//!   与解构 require 归一为 `ImportBinding` / `ReExportBinding`；
//! - 模块归一区分 `NodeBuiltin` / `Package` / `Local` / `Unsupported`，复用
//!   `analysis::arch::resolve_target` 解析相对路径与 tsconfig paths；
//! - 函数/箭头/方法参数提取为语言级 `ParamDecl`（框架角色由 taint/resolve.rs 消费）。

use std::collections::{BTreeMap, HashMap};

use oxc_ast::ast::{
    BindingIdentifier, BindingPattern, Expression, FormalParameters, ImportDeclarationSpecifier,
    PropertyKey, TSType, TSTypeAnnotation, TSTypeName,
};
use oxc_ast::AstKind;
use oxc_semantic::Semantic;
use oxc_span::GetSpan;
use oxc_syntax::symbol::SymbolId;

use crate::analysis::arch;
use crate::protocol::TsPathMapping;

/// Node.js 内置模块清单（含文档化子路径）——单一维护源：规则表引用新内置模块时同步登记。
const NODE_BUILTIN_MODULES: &[&str] = &[
    "assert",
    "assert/strict",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "dns/promises",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "inspector/promises",
    "module",
    "net",
    "os",
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "readline/promises",
    "repl",
    "stream",
    "stream/consumers",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "test",
    "test/reporters",
    "timers",
    "timers/promises",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "util/types",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModuleKind {
    NodeBuiltin,
    Package,
    Local,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleRef {
    pub kind: ModuleKind,
    pub canonical: String,
    pub specifier: String,
}

impl ModuleRef {
    /// 可参与规则函数表匹配的模块（内置/包）；Local 与 Unsupported 永不命中。
    pub fn is_matchable(&self) -> bool {
        matches!(self.kind, ModuleKind::NodeBuiltin | ModuleKind::Package)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportedName {
    Named(String),
    Default,
    Namespace,
}

#[derive(Debug, Clone)]
pub struct ImportBinding {
    pub local: SymbolId,
    pub module: ModuleRef,
    pub imported: ImportedName,
    pub type_only: bool,
}

/// O1c 跨文件 re-export 预埋：O1a 经 `FileContext::reexports()` 查询面与单测消费。
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct ReExportBinding {
    pub module: ModuleRef,
    pub imported: ImportedName,
    pub exported: String,
    pub type_only: bool,
}

/// 语言级参数事实（不含框架语义）；`pattern_path` 保留解构字段链。
#[derive(Debug, Clone)]
pub struct ParamDecl {
    pub symbol: SymbolId,
    pub pattern_path: Vec<String>,
    pub type_name: Option<String>,
    pub is_rest: bool,
}

fn normalize_builtin(name: &str) -> Option<String> {
    if !NODE_BUILTIN_MODULES.contains(&name) {
        return None;
    }
    // fs/promises 与 fs 共用现有读写 sink 表（specifier 保留原值，canonical 折叠到 fs）。
    if name == "fs/promises" {
        Some("fs".to_string())
    } else {
        Some(name.to_string())
    }
}

pub(crate) fn normalize_module(
    rel_path: &str,
    specifier: &str,
    ts_paths: &[TsPathMapping],
) -> ModuleRef {
    let make = |kind: ModuleKind, canonical: String| ModuleRef {
        kind,
        canonical,
        specifier: specifier.to_string(),
    };

    if let Some(rest) = specifier.strip_prefix("node:") {
        return match normalize_builtin(rest) {
            Some(canonical) => make(ModuleKind::NodeBuiltin, canonical),
            None => make(ModuleKind::Unsupported, rest.to_string()),
        };
    }

    if specifier.starts_with("./") || specifier.starts_with("../") || specifier.starts_with('/') {
        let resolved = arch::resolve_target(rel_path, specifier, ts_paths)
            .unwrap_or_else(|| specifier.to_string());
        return make(ModuleKind::Local, resolved);
    }

    if let Some(canonical) = normalize_builtin(specifier) {
        return make(ModuleKind::NodeBuiltin, canonical);
    }

    if let Some(resolved) = arch::resolve_target(rel_path, specifier, ts_paths) {
        return make(ModuleKind::Local, resolved);
    }

    make(ModuleKind::Package, specifier.to_string())
}

fn require_literal<'a>(
    ref2sym: &HashMap<u32, SymbolId>,
    expr: &'a Expression<'a>,
) -> Option<&'a str> {
    let Expression::CallExpression(call) = expr else {
        return None;
    };
    let Expression::Identifier(callee) = &call.callee else {
        return None;
    };
    if callee.name != "require" {
        return None;
    }
    // 仅未解析到局部符号的全局 require 才是 Node CJS require（局部遮蔽忽略）。
    if ref2sym.contains_key(&(callee.reference_id().index() as u32)) {
        return None;
    }
    match call.arguments.first().and_then(|a| a.as_expression()) {
        Some(Expression::StringLiteral(s)) => Some(s.value.as_str()),
        _ => None,
    }
}

fn static_property_key(key: &PropertyKey) -> Option<String> {
    key.static_name().map(|s| s.into_owned())
}

fn insert_import(
    imports: &mut BTreeMap<u32, ImportBinding>,
    ident: &BindingIdentifier,
    module: ModuleRef,
    imported: ImportedName,
    type_only: bool,
) {
    let Some(symbol) = ident.symbol_id.get() else {
        return;
    };
    imports.insert(
        symbol.index() as u32,
        ImportBinding {
            local: symbol,
            module,
            imported,
            type_only,
        },
    );
}

fn bind_require_pattern(
    pattern: &BindingPattern,
    module: &ModuleRef,
    imports: &mut BTreeMap<u32, ImportBinding>,
) {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => {
            insert_import(imports, bi, module.clone(), ImportedName::Default, false);
        }
        BindingPattern::ObjectPattern(obj) => {
            bind_require_object_pattern(obj, module, imports);
        }
        BindingPattern::AssignmentPattern(ap) => {
            bind_require_pattern(&ap.left, module, imports);
        }
        BindingPattern::ArrayPattern(_) => {}
    }
}

fn bind_require_object_pattern(
    obj: &oxc_ast::ast::ObjectPattern,
    module: &ModuleRef,
    imports: &mut BTreeMap<u32, ImportBinding>,
) {
    for prop in &obj.properties {
        let Some(key) = static_property_key(&prop.key) else {
            continue;
        };
        bind_require_named_value(&prop.value, &key, module, imports);
    }
}

fn bind_require_named_value(
    pattern: &BindingPattern,
    imported: &str,
    module: &ModuleRef,
    imports: &mut BTreeMap<u32, ImportBinding>,
) {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => {
            insert_import(
                imports,
                bi,
                module.clone(),
                ImportedName::Named(imported.to_string()),
                false,
            );
        }
        BindingPattern::AssignmentPattern(ap) => {
            bind_require_named_value(&ap.left, imported, module, imports);
        }
        // 嵌套对象/数组解构在 O1a 不展开（边界，见 docs/spikes/binding-aware-v0.1.md §4.6）。
        _ => {}
    }
}

fn type_annotation_head(annotation: &TSTypeAnnotation) -> Option<String> {
    let ty = annotation.type_annotation.without_parenthesized();
    let TSType::TSTypeReference(reference) = ty else {
        return None;
    };
    match &reference.type_name {
        TSTypeName::IdentifierReference(ident) => Some(ident.name.to_string()),
        TSTypeName::QualifiedName(qualified) => Some(qualified.right.name.to_string()),
        TSTypeName::ThisExpression(_) => None,
    }
}

fn collect_params(params: &FormalParameters, params_out: &mut BTreeMap<u32, ParamDecl>) {
    for item in &params.items {
        let type_name = item
            .type_annotation
            .as_deref()
            .and_then(type_annotation_head);
        let mut path = Vec::new();
        collect_param_pattern(
            &item.pattern,
            &mut path,
            type_name.as_deref(),
            false,
            params_out,
        );
    }
    if let Some(rest) = &params.rest {
        let type_name = rest
            .type_annotation
            .as_deref()
            .and_then(type_annotation_head);
        let mut path = Vec::new();
        collect_param_pattern(
            &rest.rest.argument,
            &mut path,
            type_name.as_deref(),
            true,
            params_out,
        );
    }
}

fn collect_param_pattern(
    pattern: &BindingPattern,
    path: &mut Vec<String>,
    type_name: Option<&str>,
    is_rest: bool,
    out: &mut BTreeMap<u32, ParamDecl>,
) {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => {
            let Some(symbol) = bi.symbol_id.get() else {
                return;
            };
            out.insert(
                symbol.index() as u32,
                ParamDecl {
                    symbol,
                    pattern_path: path.clone(),
                    type_name: type_name.map(str::to_string),
                    is_rest,
                },
            );
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                let Some(key) = static_property_key(&prop.key) else {
                    continue;
                };
                path.push(key);
                collect_param_pattern(&prop.value, path, type_name, is_rest, out);
                path.pop();
            }
            if let Some(rest) = &obj.rest {
                collect_param_pattern(&rest.argument, path, type_name, true, out);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for (i, elem) in arr.elements.iter().enumerate() {
                let Some(elem) = elem else {
                    continue;
                };
                path.push(format!("[{i}]"));
                collect_param_pattern(elem, path, type_name, is_rest, out);
                path.pop();
            }
            if let Some(rest) = &arr.rest {
                collect_param_pattern(&rest.argument, path, type_name, true, out);
            }
        }
        BindingPattern::AssignmentPattern(ap) => {
            collect_param_pattern(&ap.left, path, type_name, is_rest, out);
        }
    }
}

/// 请求作用域解构语义名（框架字段集合；仅解构参数角色使用）
const REQUEST_SCOPE_NAMES: &[&str] = &["query", "body", "params", "headers", "cookies"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameworkRole {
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
pub struct ParamBinding {
    pub symbol: SymbolId,
    pub role: FrameworkRole,
    pub member_path: Vec<String>,
}

/// 框架参数角色索引（构建期一次生成，随 FileContext 复用，避免每条 taint 规则重建）
#[derive(Debug, Default)]
pub struct FrameworkIndex {
    params: BTreeMap<u32, ParamBinding>,
}

impl FrameworkIndex {
    fn build(params: &BTreeMap<u32, ParamDecl>, semantic: &Semantic<'_>) -> Self {
        let mut bindings = BTreeMap::new();
        for (key, decl) in params {
            if let Some(role) = classify_role(decl, semantic) {
                bindings.insert(
                    *key,
                    ParamBinding {
                        symbol: decl.symbol,
                        role,
                        member_path: decl.pattern_path.clone(),
                    },
                );
            }
        }
        Self { params: bindings }
    }

    pub(crate) fn binding_of(&self, sym: SymbolId) -> Option<&ParamBinding> {
        self.params.get(&(sym.index() as u32))
    }
}

fn classify_role(decl: &ParamDecl, semantic: &Semantic<'_>) -> Option<FrameworkRole> {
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
    let name = semantic.scoping().symbol_name(decl.symbol);
    match name {
        "req" | "request" => Some(FrameworkRole::Request),
        "res" | "response" => Some(FrameworkRole::Response),
        "ctx" | "c" => Some(FrameworkRole::Context),
        _ => None,
    }
}

/// 同文件局部函数索引（O1b 局部函数摘要/一层调用重放）：符号 → 函数 AST 节点 index。
#[derive(Debug, Default)]
pub struct LocalFunctionIndex {
    nodes: BTreeMap<u32, u32>,
}

impl LocalFunctionIndex {
    fn build(semantic: &Semantic<'_>) -> Self {
        let mut by_span: BTreeMap<(u32, u32), u32> = BTreeMap::new();
        let mut nodes: BTreeMap<u32, u32> = BTreeMap::new();
        for (nid, node) in semantic.nodes().iter_enumerated() {
            let idx = nid.index() as u32;
            match node.kind() {
                AstKind::Function(func) => {
                    if let Some(id) = &func.id {
                        if let Some(sym) = id.symbol_id.get() {
                            nodes.insert(sym.index() as u32, idx);
                        }
                    }
                    by_span.insert((func.span.start, func.span.end), idx);
                }
                AstKind::ArrowFunctionExpression(arrow) => {
                    by_span.insert((arrow.span.start, arrow.span.end), idx);
                }
                _ => {}
            }
        }
        for (_, node) in semantic.nodes().iter_enumerated() {
            let AstKind::VariableDeclarator(vd) = node.kind() else {
                continue;
            };
            let Some(init) = &vd.init else {
                continue;
            };
            if !matches!(
                init,
                Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
            ) {
                continue;
            }
            let span = init.span();
            let Some(&fn_idx) = by_span.get(&(span.start, span.end)) else {
                continue;
            };
            if let BindingPattern::BindingIdentifier(bi) = &vd.id {
                if let Some(sym) = bi.symbol_id.get() {
                    nodes.insert(sym.index() as u32, fn_idx);
                }
            }
        }
        Self { nodes }
    }

    pub(crate) fn node_of(&self, sym: SymbolId) -> Option<u32> {
        self.nodes.get(&(sym.index() as u32)).copied()
    }
}

#[derive(Default)]
pub struct BindingIndex {
    imports: BTreeMap<u32, ImportBinding>,
    reexports: Vec<ReExportBinding>,
    params: BTreeMap<u32, ParamDecl>,
    framework: FrameworkIndex,
    local_fns: LocalFunctionIndex,
}

impl BindingIndex {
    pub(crate) fn build(
        semantic: &Semantic<'_>,
        rel_path: &str,
        ref2sym: &HashMap<u32, SymbolId>,
        ts_paths: &[TsPathMapping],
    ) -> Self {
        let mut index = Self::default();
        for (_, node) in semantic.nodes().iter_enumerated() {
            match node.kind() {
                AstKind::ImportDeclaration(imp) => {
                    let module = normalize_module(rel_path, imp.source.value.as_str(), ts_paths);
                    let decl_type_only = imp.import_kind.is_type();
                    let Some(specifiers) = &imp.specifiers else {
                        continue;
                    };
                    for spec in specifiers {
                        match spec {
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                                insert_import(
                                    &mut index.imports,
                                    &s.local,
                                    module.clone(),
                                    ImportedName::Default,
                                    decl_type_only,
                                );
                            }
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => {
                                insert_import(
                                    &mut index.imports,
                                    &s.local,
                                    module.clone(),
                                    ImportedName::Namespace,
                                    decl_type_only,
                                );
                            }
                            ImportDeclarationSpecifier::ImportSpecifier(s) => {
                                insert_import(
                                    &mut index.imports,
                                    &s.local,
                                    module.clone(),
                                    ImportedName::Named(s.imported.name().to_string()),
                                    decl_type_only || s.import_kind.is_type(),
                                );
                            }
                        }
                    }
                }
                AstKind::ExportFromDeclaration(decl) => {
                    let module = normalize_module(rel_path, decl.source.value.as_str(), ts_paths);
                    let decl_type_only = decl.export_kind.is_type();
                    for spec in &decl.specifiers {
                        index.reexports.push(ReExportBinding {
                            module: module.clone(),
                            imported: ImportedName::Named(spec.local.name().to_string()),
                            exported: spec.exported.name().to_string(),
                            type_only: decl_type_only || spec.export_kind.is_type(),
                        });
                    }
                }
                AstKind::ExportAllDeclaration(decl) => {
                    let module = normalize_module(rel_path, decl.source.value.as_str(), ts_paths);
                    let exported = decl
                        .exported
                        .as_ref()
                        .map(|name| name.name().to_string())
                        .unwrap_or_else(|| "*".to_string());
                    index.reexports.push(ReExportBinding {
                        module,
                        imported: ImportedName::Namespace,
                        exported,
                        type_only: decl.export_kind.is_type(),
                    });
                }
                AstKind::VariableDeclarator(vd) => {
                    let Some(init) = &vd.init else {
                        continue;
                    };
                    let Some(spec) = require_literal(ref2sym, init) else {
                        continue;
                    };
                    let module = normalize_module(rel_path, spec, ts_paths);
                    bind_require_pattern(&vd.id, &module, &mut index.imports);
                }
                AstKind::Function(func) => {
                    collect_params(&func.params, &mut index.params);
                }
                AstKind::ArrowFunctionExpression(arrow) => {
                    collect_params(&arrow.params, &mut index.params);
                }
                _ => {}
            }
        }
        index.framework = FrameworkIndex::build(&index.params, semantic);
        index.local_fns = LocalFunctionIndex::build(semantic);
        index
    }

    pub(crate) fn import_of(&self, sym: SymbolId) -> Option<&ImportBinding> {
        self.imports.get(&(sym.index() as u32))
    }

    pub(crate) fn param_decl(&self, sym: SymbolId) -> Option<&ParamDecl> {
        self.params.get(&(sym.index() as u32))
    }

    pub(crate) fn param_decls(&self) -> impl Iterator<Item = &ParamDecl> {
        self.params.values()
    }

    pub(crate) fn reexports(&self) -> &[ReExportBinding] {
        &self.reexports
    }

    pub(crate) fn framework(&self) -> &FrameworkIndex {
        &self.framework
    }

    pub(crate) fn local_functions(&self) -> &LocalFunctionIndex {
        &self.local_fns
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::{with_context, with_context_config, FileContext};

    fn imports_by_name<'a>(ctx: &'a FileContext) -> HashMap<String, &'a ImportBinding> {
        ctx.bindings
            .imports
            .values()
            .map(|b| (ctx.semantic().scoping().symbol_name(b.local).to_string(), b))
            .collect()
    }

    fn params_by_name<'a>(ctx: &'a FileContext) -> HashMap<String, &'a ParamDecl> {
        ctx.param_decls()
            .map(|p| {
                (
                    ctx.semantic().scoping().symbol_name(p.symbol).to_string(),
                    p,
                )
            })
            .collect()
    }

    #[test]
    fn esm_imports_bindings_and_type_only() {
        let source = "\
import fs from 'node:fs'
import * as fsp from 'fs/promises'
import { readFileSync as rf, type Stats } from 'node:fs'
import type { Dirent } from 'node:fs'
import axios from 'axios'
import { merge } from 'lodash'
";
        let allocator = oxc_allocator::Allocator::default();
        with_context(&allocator, "src/a.ts", source, |ctx| {
            let imports = imports_by_name(ctx);
            assert_eq!(imports.len(), 7);
            let fs = imports["fs"];
            assert_eq!(fs.module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(fs.module.canonical, "fs");
            assert_eq!(fs.module.specifier, "node:fs");
            assert_eq!(fs.imported, ImportedName::Default);
            assert!(!fs.type_only);

            let fsp = imports["fsp"];
            assert_eq!(fsp.module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(fsp.module.canonical, "fs");
            assert_eq!(fsp.module.specifier, "fs/promises");
            assert_eq!(fsp.imported, ImportedName::Namespace);

            let rf = imports["rf"];
            assert_eq!(rf.imported, ImportedName::Named("readFileSync".into()));
            assert!(!rf.type_only);

            assert!(imports["Stats"].type_only);
            assert!(imports["Dirent"].type_only);

            assert_eq!(imports["axios"].module.kind, ModuleKind::Package);
            assert_eq!(imports["axios"].module.canonical, "axios");
            assert_eq!(
                imports["merge"].imported,
                ImportedName::Named("merge".into())
            );
        });
    }

    #[test]
    fn require_bindings_literal_destructuring_and_shadow() {
        let source = "\
const fs = require('node:fs')
const { readFileSync: rf, basename } = require('fs')
function load() {
  const cp = require('child_process')
  return cp
}
function shadowed() {
  const require = () => ({})
  return require('fs')
}
const dyn = require(getName())
";
        let allocator = oxc_allocator::Allocator::default();
        with_context(&allocator, "src/a.ts", source, |ctx| {
            let imports = imports_by_name(ctx);
            assert_eq!(imports["fs"].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(imports["fs"].module.canonical, "fs");
            assert_eq!(imports["fs"].imported, ImportedName::Default);
            assert_eq!(
                imports["rf"].imported,
                ImportedName::Named("readFileSync".into())
            );
            assert_eq!(
                imports["basename"].imported,
                ImportedName::Named("basename".into())
            );
            assert_eq!(imports["cp"].module.canonical, "child_process");
            assert_eq!(imports["cp"].imported, ImportedName::Default);
            // 局部遮蔽 require 与动态 require 均不建绑定
            assert!(!imports.contains_key("fake"));
            assert!(!imports.contains_key("dyn"));
        });
    }

    #[test]
    fn module_normalization_boundaries_and_ts_paths() {
        let source = "\
import a from 'node:fs'
import b from 'fs'
import c from 'node:fs/promises'
import d from 'fs/promises'
import e from 'node:axios'
import f from 'fs-extra'
import g from './fs'
import h from '@lib/util'
import t from 'node:test'
";
        let ts_paths: Vec<TsPathMapping> =
            serde_json::from_str(r#"[{"pattern":"@lib/*","targets":["src/lib/*"]}]"#).unwrap();
        let allocator = oxc_allocator::Allocator::default();
        with_context_config(&allocator, "src/sub/a.ts", source, &ts_paths, |ctx| {
            let imports = imports_by_name(ctx);
            assert_eq!(imports["a"].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(imports["a"].module.canonical, "fs");
            assert_eq!(imports["b"].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(imports["b"].module.canonical, "fs");
            assert_eq!(imports["c"].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(imports["c"].module.canonical, "fs");
            assert_eq!(imports["c"].module.specifier, "node:fs/promises");
            assert_eq!(imports["d"].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(imports["d"].module.canonical, "fs");
            assert_eq!(imports["d"].module.specifier, "fs/promises");
            assert_eq!(imports["e"].module.kind, ModuleKind::Unsupported);
            assert_eq!(imports["f"].module.kind, ModuleKind::Package);
            assert_eq!(imports["f"].module.canonical, "fs-extra");
            assert_eq!(imports["g"].module.kind, ModuleKind::Local);
            assert_eq!(imports["g"].module.canonical, "src/sub/fs");
            assert_eq!(imports["h"].module.kind, ModuleKind::Local);
            assert_eq!(imports["h"].module.canonical, "src/lib/util");
            assert_eq!(imports["t"].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(imports["t"].module.canonical, "test");
        });
    }

    #[test]
    fn reexports_binding_records_esm_from_forms() {
        let source = "\
export { readFileSync as rf } from 'node:fs'
export type { Stats } from 'node:fs'
export * from './util'
export * as ns from 'node:path'
";
        let allocator = oxc_allocator::Allocator::default();
        with_context(&allocator, "src/a.ts", source, |ctx| {
            let reexports = ctx.reexports();
            assert_eq!(reexports.len(), 4);
            assert_eq!(reexports[0].module.kind, ModuleKind::NodeBuiltin);
            assert_eq!(reexports[0].module.canonical, "fs");
            assert_eq!(
                reexports[0].imported,
                ImportedName::Named("readFileSync".into())
            );
            assert_eq!(reexports[0].exported, "rf");
            assert!(!reexports[0].type_only);
            assert!(reexports[1].type_only);
            assert_eq!(reexports[1].exported, "Stats");
            assert_eq!(reexports[2].module.kind, ModuleKind::Local);
            assert_eq!(reexports[2].exported, "*");
            assert_eq!(reexports[2].imported, ImportedName::Namespace);
            assert_eq!(reexports[3].module.canonical, "path");
            assert_eq!(reexports[3].exported, "ns");
        });
    }

    #[test]
    fn param_decls_extract_direct_destructured_rest_and_types() {
        let source = "\
export function handler(req: Request, res: Response, { query, body: { user } }: Request, ...rest: any[]) {
  return (ctx: Context, { params: p }) => 0
}
class C {
  m(creq, cres) { return [creq, cres] }
}
";
        let allocator = oxc_allocator::Allocator::default();
        with_context(&allocator, "a.ts", source, |ctx| {
            let params = params_by_name(ctx);
            let req = params["req"];
            assert!(req.pattern_path.is_empty());
            assert_eq!(req.type_name.as_deref(), Some("Request"));
            assert!(!req.is_rest);

            let res = params["res"];
            assert_eq!(res.type_name.as_deref(), Some("Response"));

            let query = params["query"];
            assert_eq!(query.pattern_path, vec!["query".to_string()]);
            assert_eq!(query.type_name.as_deref(), Some("Request"));

            let user = params["user"];
            assert_eq!(
                user.pattern_path,
                vec!["body".to_string(), "user".to_string()]
            );

            let rest = params["rest"];
            assert!(rest.is_rest);

            let ctx_p = params["ctx"];
            assert_eq!(ctx_p.type_name.as_deref(), Some("Context"));

            let p = params["p"];
            assert_eq!(p.pattern_path, vec!["params".to_string()]);

            // 类方法也经 Function 节点收集参数
            assert!(params.contains_key("creq"));
            assert!(params.contains_key("cres"));
        });
    }
}
