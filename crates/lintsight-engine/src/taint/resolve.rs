//! 名称/导入解析辅助：成员链末两段、导入别名归一、请求作用域短名（O1a 的落点）。

use std::collections::BTreeMap;

use oxc_ast::ast::{Expression, ImportDeclarationSpecifier};

use crate::context::FileContext;

/// map 家族迭代方法：回调逐元素调用 → 回调参数继承容器污染（v0 补齐④，
/// for-of 迭代变量传播的函数式对应物；容器驱动，非 spike 式全参数 source）
pub(crate) const CALLBACK_ITER_METHODS: &[&str] = &["map", "forEach", "filter", "flatMap"];

/// options 对象的 URL 语义键：任一键的 value 污染 → 整个对象视为污染（v0 补齐③，
/// `axios({ url: tainted })` 形态）
pub(crate) const URL_KEYS: &[&str] = &["url", "uri", "baseURL", "hostname"];

/// 请求作用域解构语义名（M3 召回扩充，juice-shop redirect 埋洞实证）：
/// Express/Koa/Hono 处理器 `({ query }, res)` 把请求体解构成局部绑定，
/// 之后 `query.to` 形态的成员访问链根即这些短名。v0 无跨函数绑定分析，
/// 以「链根名 ∈ 本表」保守视为外部可控 source（成员表匹配的解构回退）。
/// 撞名代价文档化于 no-open-redirect/no-ssrf 的 falsePositives。
pub(crate) const REQUEST_SCOPE_NAMES: &[&str] = &["query", "body", "params", "headers", "cookies"];

/// 导入别名归一收录的标准模块（`node:` 前缀剥除后匹配；对齐 rules/taint/* 各函数表
/// 的 obj 名——fs/cp/child_process/axios/http/https/lodash/_/path）
const KNOWN_MODULES: &[&str] = &[
    "fs",
    "child_process",
    "axios",
    "http",
    "https",
    "lodash",
    "path",
];

/// 调用/成员链的 (命名空间, 末段名)：取链上最后两段。
/// `fs.readFileSync` → ("fs","readFileSync")；`c.req.query` → ("req","query")；
/// 裸标识符 `exec(...)` → ("","exec")（obj 空串约定 = 无命名空间形态）。
pub(crate) fn member_name<'a>(expr: &'a Expression<'a>) -> (&'a str, &'a str) {
    match expr {
        Expression::StaticMemberExpression(m) => {
            // 链末段 (m.object 的末段名, m.property)
            let obj = match &m.object {
                Expression::Identifier(i) => i.name.as_str(),
                Expression::StaticMemberExpression(inner) => inner.property.name.as_str(),
                _ => "",
            };
            (obj, m.property.name.as_str())
        }
        Expression::Identifier(i) => ("", i.name.as_str()),
        _ => ("", ""),
    }
}

/// 导入别名表（v0 补齐②）：default/namespace 导入的 local 名 → 归一模块名
/// （`import fs2 from 'node:fs'` → fs2 → "fs"）。只收录函数表涉及的标准模块；
/// 命名导入维持裸标识符 obj=""约定，不在本表范围。
pub(crate) fn collect_imports<'a>(ctx: &FileContext<'a>) -> BTreeMap<&'a str, &'a str> {
    let mut map: BTreeMap<&'a str, &'a str> = BTreeMap::new();
    for (_, node) in ctx.semantic().nodes().iter_enumerated() {
        if let oxc_ast::AstKind::ImportDeclaration(imp) = node.kind() {
            let src = imp.source.value.as_str();
            let module = src.strip_prefix("node:").unwrap_or(src);
            if !KNOWN_MODULES.contains(&module) {
                continue;
            }
            if let Some(specifiers) = &imp.specifiers {
                for spec in specifiers {
                    let local = match spec {
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => &s.local,
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => &s.local,
                        ImportDeclarationSpecifier::ImportSpecifier(_) => continue,
                    };
                    map.insert(local.name.as_str(), module);
                }
            }
        }
    }
    map
}
