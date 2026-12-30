//! taint 引擎（M2-DR2，spike ⑤ 模型产品化）：CFG 块前向 worklist + SymbolId 污染集。
//!
//! 污染集单调只增 → 不动点必收敛；回边（循环）由迭代自然处理，sink 按 span offset
//! 去重（spike ⑤ 教训 #3）。
//!
//! 表治理（M2-DR5）：source/propagator/sanitizer/sink 全部注册表驱动，
//! `TaintTables::validate` 做两两交叠校验（spike ⑤ 教训 #1：readdirSync 曾同时进
//! source/sink 表产生自指报告）；规则登记期调用，cargo test 锁定。
//!
//! 模块划分：
//! - `mod.rs`：公共类型（EventKind / TaintTables / SinkHit）+ worklist 主流程 `run`
//! - `state.rs`：块污染状态 `BlockState`
//! - `resolve.rs`：绑定感知解析（import/require 绑定、框架参数角色、模块/全局目标）
//! - `eval.rs`：表达式求值传播 + 节点处理/回调重放
//!
//! v0 范围（no-path-traversal，CWE-22）：
//! - source：`fs.readdirSync` 结果（外部可控文件名清单）+ 成员表达式形态（FR-303，
//!   `req.query` 等访问即污染）。函数参数不作为 source（spike ⑤ 的保守近似在真实
//!   项目会误报风暴，跨过程参数污点留给 M3）
//! - propagator：`path.join` 返回值、直接赋值、for-of 迭代变量（spike ⑤ 教训 #2）、
//!   索引访问 `files[i]`、模板串、字符串拼接、解构绑定、map 家族回调参数
//! - sanitizer：`path.basename`（剥离目录成分；在污染实参上清洗时记 sanitizer 事件）
//! - sink：fs 读写内容 API 的第一参数
//!
//! O1a 绑定感知（strict）：
//! - 模块 API 必须解析到 import/require 绑定（ESM named/default/namespace、CJS 字面量
//!   require + 解构、`node:` 归一、`fs/promises`/`fs.promises.*`）；Local/Unsupported 不报；
//! - 全局 API 仅在表级 `global_calls`（如 ssrf 的 `fetch`）/`global_objects`（如
//!   `Object.assign`）白名单且未被局部遮蔽时命中；
//! - `req/res/ctx/c` 成员访问需根符号是函数参数/解构参数或可识别 TS 类型标注；
//!   任意对象链（`foo.req.query`）与普通局部解构不被当作请求源；
//! - 已知边界：动态 `require(expr)`、局部遮蔽 require、嵌套解构
//!   （`const { promises: fsp } = require('fs')`）、跨文件/跨过程传播（M3）不做；
//!   命名导入别名/解构传播/options 对象形态/map 回调参数污染均已支持。
//!
//! 证据链（design-m2 §4.2）：每个 sink 命中携带 pathEvents
//! （source → propagation* → [sanitizer] → sink），平台 AI 研判（FR-601）依赖。

mod eval;
mod interproc;
mod resolve;
mod state;

use std::collections::BTreeMap;

use oxc_ast::ast::{CallExpression, Expression};
use oxc_span::Span;

use crate::context::{FileContext, FrameworkRole, ModuleKind};
use crate::protocol::PathEvent;

use eval::Analyzer;
use interproc::resolve_import_call_key;
use resolve::ResolvedTarget;
use state::BlockState;

pub(crate) use interproc::{
    collect_file_info, parse_param_marker, run_with_interproc as run_interproc_hits,
    summarize_exports_in_context, FileInterprocInfo, FunctionSummary,
};

/// 回调体重放最大递归深度（O5）：避免嵌套 map/forEach 回调递归重放导致栈溢出；
/// 超限按保守截断（宁可漏报不可挂起/崩溃）。
pub(crate) const MAX_CALLBACK_DEPTH: usize = 8;

/// 函数表条目：(命名空间对象, 方法名)，如 ("fs", "readdirSync")。按名字匹配——
/// 不解析 import 绑定（v0 边界，见模块文档）。
type FuncKey = (&'static str, &'static str);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventKind {
    Source,
    Propagation,
    Sanitizer,
    Sink,
}

impl EventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EventKind::Source => "source",
            EventKind::Propagation => "propagation",
            EventKind::Sanitizer => "sanitizer",
            EventKind::Sink => "sink",
        }
    }
}

pub(crate) fn event_owned(kind: EventKind, obj: &str, func: &str, offset: u32) -> PathEvent {
    PathEvent {
        kind: kind.as_str(),
        node: format!("{obj}.{func}"),
        offset,
        line: 0,
        column: 0,
        file: None,
    }
}

/// 引擎函数表（M2-DR5 注册表）。字段顺序即事件链语义分层。
pub struct TaintTables {
    pub name: &'static str,
    /// 调用形态 source：`fs.readdirSync(...)` 返回值污染
    pub sources: &'static [FuncKey],
    /// 成员表达式形态 source（FR-303 后端扩展）：`req.query` / `req.body` 访问即污染；
    /// 同名调用形态（Hono `c.req.query()`）同样污染。匹配「链上相邻段对」
    pub member_sources: &'static [FuncKey],
    pub propagators: &'static [FuncKey],
    pub sanitizers: &'static [FuncKey],
    /// sink 的 (obj, func)：obj 为空串 = 裸标识符调用（如 `import { exec } from 'node:child_process'`）
    pub sinks: &'static [FuncKey],
    /// sink 检查的参数位（0-based）。多数规则 = 0（exec(cmd)/fetch(url)）；
    /// 原型污染 = 1（Object.assign(target, 源)——污染点在第二个参数）。每规则一个值。
    pub sink_arg_index: usize,
    /// 字面量前缀锚定拼接视为清洁（M3 误报分析反哺，仅 no-open-redirect 开启）：
    /// `'/user/' + id` / `` `/user/${id}` `` 的字面量前缀锚定目标路径，无法
    /// 逃逸为站外 URL（`//evil.com` 拼进前缀后仍是相对路径）→ 不构成开放重定向。
    /// 整段可变量（`req.query.url`）照报。路径穿越/SSRF 等规则不开此开关
    /// （锚定拼接照样可注入 `../` / 撞内网 host）。
    pub anchored_concat_clean: bool,
    /// 未绑定全局调用白名单（O1a）：仅这些名字允许以未解析全局标识符命中（如 fetch）。
    pub global_calls: &'static [&'static str],
    /// 未绑定全局对象白名单（O1a）：仅这些对象成员允许命中（如 Object.assign）。
    pub global_objects: &'static [&'static str],
    /// O1b 字段敏感 options 对象语义（如 SSRf/axios({ url })）：sink 实参为对象字段污染时
    /// 仅路径首段命中 `URL_KEYS` 的字段视为污染（避免 timeout 等无关字段误报）。
    pub options_url_keys: bool,
}

impl TaintTables {
    /// 登记期交叠校验：五张表两两不得含相同 (obj, func)——自指传播/清洗即报告
    /// 的根源（spike ⑤ 教训 #1 制度化）。
    pub fn validate(&self) -> Result<(), String> {
        let tables = [
            ("sources", self.sources),
            ("member_sources", self.member_sources),
            ("propagators", self.propagators),
            ("sanitizers", self.sanitizers),
            ("sinks", self.sinks),
        ];
        for i in 0..tables.len() {
            for j in (i + 1)..tables.len() {
                for a in tables[i].1 {
                    if tables[j].1.contains(a) {
                        return Err(format!(
                            "taint tables [{}] ∩ [{}] 交叠：{}::{}（{} 表）",
                            tables[i].0, tables[j].0, a.0, a.1, self.name
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    /// 按值查表（arena 生命周期键 vs 'static 表条目）
    pub(crate) fn member_kind(&self, key: (&str, &str)) -> Option<EventKind> {
        let in_table = |t: &'static [FuncKey]| t.iter().any(|k| k.0 == key.0 && k.1 == key.1);
        if in_table(self.sources) || in_table(self.member_sources) {
            Some(EventKind::Source)
        } else if in_table(self.propagators) {
            Some(EventKind::Propagation)
        } else if in_table(self.sanitizers) {
            Some(EventKind::Sanitizer)
        } else if in_table(self.sinks) {
            Some(EventKind::Sink)
        } else {
            None
        }
    }

    fn aliases_contain(table: &[FuncKey], role: FrameworkRole, member: &str) -> bool {
        role.aliases()
            .iter()
            .any(|alias| table.iter().any(|k| k.0 == *alias && k.1 == member))
    }

    /// 框架源成员：按角色别名集合匹配 member_sources（rank 与变量名解耦）。
    pub(crate) fn framework_source_member(&self, role: FrameworkRole, member: &str) -> bool {
        Self::aliases_contain(self.member_sources, role, member)
    }

    fn framework_kind(&self, role: FrameworkRole, member: &str) -> Option<EventKind> {
        if Self::aliases_contain(self.sources, role, member)
            || Self::aliases_contain(self.member_sources, role, member)
        {
            Some(EventKind::Source)
        } else if Self::aliases_contain(self.propagators, role, member) {
            Some(EventKind::Propagation)
        } else if Self::aliases_contain(self.sanitizers, role, member) {
            Some(EventKind::Sanitizer)
        } else if Self::aliases_contain(self.sinks, role, member) {
            Some(EventKind::Sink)
        } else {
            None
        }
    }

    /// 绑定解析目标 → 表事件类别（O1a 统一匹配入口；strict 门控在本函数）。
    pub(crate) fn resolved_kind(&self, target: &ResolvedTarget) -> Option<EventKind> {
        match target {
            ResolvedTarget::ModuleCall { module, export } => {
                if !module.is_matchable()
                    || !matches!(module.kind, ModuleKind::NodeBuiltin | ModuleKind::Package)
                {
                    return None;
                }
                self.member_kind((module.canonical.as_str(), export.as_str()))
            }
            ResolvedTarget::ModuleDefaultCall { module } => {
                if !module.is_matchable()
                    || !matches!(module.kind, ModuleKind::NodeBuiltin | ModuleKind::Package)
                {
                    return None;
                }
                self.member_kind(("", module.canonical.as_str()))
            }
            ResolvedTarget::GlobalCall { name } => {
                if !self.global_calls.contains(&name.as_str()) {
                    return None;
                }
                self.member_kind(("", name.as_str()))
            }
            ResolvedTarget::GlobalMember { object, member } => {
                if !self.global_objects.contains(&object.as_str()) {
                    return None;
                }
                self.member_kind((object.as_str(), member.as_str()))
            }
            ResolvedTarget::FrameworkMember { role, member, .. } => {
                self.framework_kind(*role, member.as_str())
            }
            ResolvedTarget::SyntheticMember { namespace, member } => {
                self.member_kind((namespace, member.as_str()))
            }
        }
    }

    pub(crate) fn is_sink_resolved(&self, target: &ResolvedTarget) -> bool {
        self.resolved_kind(target) == Some(EventKind::Sink)
    }

    /// 事件/诊断展示键：模块与全局沿用既有 canonical 显示；框架成员保留原文链段。
    pub(crate) fn resolved_display(target: &ResolvedTarget) -> (String, String) {
        match target {
            ResolvedTarget::ModuleCall { module, export } => {
                (module.canonical.clone(), export.clone())
            }
            ResolvedTarget::ModuleDefaultCall { module } => {
                (String::new(), module.canonical.clone())
            }
            ResolvedTarget::GlobalCall { name } => (String::new(), name.clone()),
            ResolvedTarget::GlobalMember { object, member } => (object.clone(), member.clone()),
            ResolvedTarget::FrameworkMember { root, member, .. } => (root.clone(), member.clone()),
            ResolvedTarget::SyntheticMember { namespace, member } => {
                ((*namespace).to_string(), member.clone())
            }
        }
    }

    /// 锚定前缀的字面量文本：纯字符串字面量取值，模板串取首静态段
    /// （cooked 优先，raw 兜底）。非字面量形态返回 None。
    fn anchored_prefix_text<'a>(expr: &'a Expression<'a>) -> Option<&'a str> {
        match expr {
            Expression::StringLiteral(s) => Some(s.value.as_str()),
            Expression::TemplateLiteral(t) => {
                let q = t.quasis.first()?;
                Some(match &q.value.cooked {
                    Some(c) => c.as_str(),
                    None => q.value.raw.as_str(),
                })
            }
            _ => None,
        }
    }

    /// 锚定前缀有效性：剥除前导空白后须非空、不为 `/`、不以 `//` 开头——
    /// 否则可被拼接逃逸为站外 URL（URL 解析剥前导空白；`/`+`/evil.com` =
    /// 协议相对 `//evil.com`）。M3 review 发现 ①② 反哺。
    pub(crate) fn is_anchored_prefix(expr: &Expression) -> bool {
        Self::anchored_prefix_text(expr).is_some_and(|text| {
            let t = text.trim_start();
            !t.is_empty() && t != "/" && !t.starts_with("//")
        })
    }
}

#[derive(Debug, Clone)]
pub struct SinkHit {
    pub span: Span,
    /// sink 函数（owned，arena 释放后仍存活）
    pub func: (String, String),
    /// 证据链：source → propagation* → [sanitizer] → sink
    pub events: Vec<PathEvent>,
    /// O1c：sink 所在文件（None = 当前分析文件；Some = 跨文件摘要 sink）
    pub file: Option<String>,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

/// O1c 跨文件摘要环境：供 Analyzer 解析本地 import 调用并实例化返回/ sink 效果。
#[derive(Default, Clone)]
pub(crate) struct InterprocEnv {
    pub summaries: BTreeMap<(String, String), FunctionSummary>,
    pub aliases: BTreeMap<(String, String), (String, String)>,
}

impl InterprocEnv {
    pub(crate) fn lookup_call(
        &self,
        ctx: &FileContext,
        call: &CallExpression,
    ) -> Option<(FunctionSummary, String)> {
        let key = resolve_import_call_key(ctx, call)?;
        let actual = self.aliases.get(&key).unwrap_or(&key);
        let summary = self.summaries.get(actual)?.clone();
        Some((summary, key.1))
    }
}

fn run_with_budget_inner<'a, 't>(
    ctx: &'a FileContext<'a>,
    tables: &'t TaintTables,
    max_iters_override: Option<usize>,
    interproc: Option<&'t InterprocEnv>,
) -> (Vec<SinkHit>, bool) {
    tables
        .validate()
        .expect("taint tables 交叠（登记期必须拦截）");

    let cfg = ctx.semantic().cfg().expect("CFG 未构建");
    let mut analyzer = Analyzer {
        ctx,
        tables,
        framework: ctx.framework(),
        local_fns: ctx.local_functions(),
        call_depth: 0,
        callback_depth: 0,
        processed_local_calls: std::collections::BTreeSet::new(),
        hits: Vec::new(),
        interproc,
    };

    let mut in_state: BTreeMap<u32, BlockState> = BTreeMap::new();
    let mut out_state: BTreeMap<u32, BlockState> = BTreeMap::new();
    let mut worklist: Vec<u32> = (0..cfg.basic_blocks.len() as u32).collect();
    let mut iterations = 0usize;
    let max_iters = max_iters_override.unwrap_or_else(|| 64 * cfg.basic_blocks.len().max(1));
    let mut hit_iteration_limit = false;

    while let Some(block) = worklist.pop() {
        iterations += 1;
        if iterations > max_iters {
            // 不动点超限 = 状态机异常；宁可漏报不可死循环（fail-safe，对齐 M2-DR3 精神）
            hit_iteration_limit = true;
            break;
        }
        let mut state = in_state.remove(&block).unwrap_or_default();
        analyzer.begin_block();
        for nid in ctx.block_nodes().get(block as usize).into_iter().flatten() {
            analyzer.process_node(*nid, &mut state);
        }

        // out 扩大才向后继传播（O1b：按 (SymbolId, FieldPath) 语义子集判断）
        let propagated = out_state
            .get(&block)
            .is_none_or(|old| !state.is_subset_of(old));
        out_state.insert(block, state.clone());
        if propagated {
            let bnode = oxc_cfg::BlockNodeId::new(block as usize);
            for succ in cfg
                .graph()
                .neighbors_directed(bnode, oxc_cfg::graph::Direction::Outgoing)
            {
                let entry = in_state.entry(succ.index() as u32).or_default();
                if entry.merge_from(&state) {
                    worklist.push(succ.index() as u32);
                }
            }
        }
    }

    (analyzer.hits, hit_iteration_limit)
}

pub fn run(ctx: &FileContext, tables: &TaintTables) -> Vec<SinkHit> {
    let (hits, _) = run_with_budget_inner(ctx, tables, None, None);
    hits
}

/// O1c：带跨文件摘要环境的 taint 分析（保留过程内分析 + 追加跨文件调用解析）
pub(crate) fn run_with_interproc(
    ctx: &FileContext,
    tables: &TaintTables,
    env: &InterprocEnv,
) -> Vec<SinkHit> {
    let (hits, _) = run_with_budget_inner(ctx, tables, None, Some(env));
    hits
}

/// O5 测试钩子：显式预算触发 max_iters 哨兵（返回 hits + 是否触限）
#[cfg(test)]
pub(crate) fn run_with_budget(
    ctx: &FileContext,
    tables: &TaintTables,
    max_iters: usize,
) -> (Vec<SinkHit>, bool) {
    run_with_budget_inner(ctx, tables, Some(max_iters), None)
}
