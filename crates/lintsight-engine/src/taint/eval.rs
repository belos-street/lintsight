//! 表达式污点求值 + 节点处理/回调重放（`Analyzer`）。
//! 规则表策略仅经 `TaintTables` 注入；本模块不包含任何具体规则 id/表。

use std::collections::BTreeMap;

use oxc_ast::ast::{
    AssignmentTarget, BindingPattern, Expression, ForStatementLeft, ObjectPropertyKind,
};
use oxc_span::{GetSpan, Span};
use oxc_syntax::symbol::SymbolId;

use super::resolve::{member_name, CALLBACK_ITER_METHODS, REQUEST_SCOPE_NAMES, URL_KEYS};
use super::state::BlockState;
use super::{event, EventKind, SinkHit, TaintTables};
use crate::context::FileContext;
use crate::protocol::PathEvent;

pub(crate) struct Analyzer<'a, 't> {
    pub(crate) ctx: &'a FileContext<'a>,
    pub(crate) tables: &'t TaintTables,
    /// 导入别名表（collect_imports）：local 名 → 归一模块名
    pub(crate) imports: BTreeMap<&'a str, &'a str>,
    pub(crate) hits: Vec<SinkHit>,
}

impl<'a, 't> Analyzer<'a, 't> {
    /// member 链 (obj, func)，obj 经导入别名表归一（v0 补齐②）：
    /// `import fs2 from 'fs'` 的 `fs2.readFileSync` → ("fs", "readFileSync")
    fn member_key(&self, expr: &'a Expression<'a>) -> (&'a str, &'a str) {
        let (obj, func) = member_name(expr);
        (self.imports.get(obj).copied().unwrap_or(obj), func)
    }

    /// 解构模式展开（v0 补齐①）：把污染传给模式绑定的全部符号——ObjectPattern
    /// 取 BindingProperty 的 value，ArrayPattern 取元素；默认值（AssignmentPattern）
    /// 与 rest 递归展开。chain 由调用方持引用，逐绑定 clone 分发。
    fn taint_binding_pattern(
        &self,
        pattern: &BindingPattern,
        chain: &[PathEvent],
        state: &mut BlockState,
    ) {
        match pattern {
            BindingPattern::BindingIdentifier(bi) => state.taint(bi.symbol_id(), chain.to_vec()),
            BindingPattern::ObjectPattern(obj) => {
                for prop in &obj.properties {
                    self.taint_binding_pattern(&prop.value, chain, state);
                }
                if let Some(rest) = &obj.rest {
                    self.taint_binding_pattern(&rest.argument, chain, state);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for elem in arr.elements.iter().flatten() {
                    self.taint_binding_pattern(elem, chain, state);
                }
                if let Some(rest) = &arr.rest {
                    self.taint_binding_pattern(&rest.argument, chain, state);
                }
            }
            BindingPattern::AssignmentPattern(ap) => {
                self.taint_binding_pattern(&ap.left, chain, state);
            }
        }
    }

    pub(crate) fn process_node(&mut self, node_idx: u32, state: &mut BlockState) {
        match self.kind(node_idx) {
            // const x = <tainted> / const { a } = <tainted> / const [x] = <tainted>
            oxc_ast::AstKind::VariableDeclarator(vd) => {
                if let Some(init) = &vd.init {
                    let mut extra = Vec::new();
                    if let Some(chain) = self.eval(init, state, &mut extra) {
                        // v0 补齐①：BindingIdentifier 直绑 + 解构模式（Object/Array）展开
                        self.taint_binding_pattern(&vd.id, &chain, state);
                    }
                }
            }
            // x = <tainted>
            oxc_ast::AstKind::AssignmentExpression(assign) => {
                if let AssignmentTarget::AssignmentTargetIdentifier(ident) = &assign.left {
                    if let Some(sid) = self.sym_of_ref(ident.reference_id()) {
                        let mut extra = Vec::new();
                        if let Some(chain) = self.eval(&assign.right, state, &mut extra) {
                            state.taint(sid, chain);
                        }
                    }
                }
            }
            // sink 检查：fs.readFileSync(<tainted>) 等——参数位由表配置（sink_arg_index）
            oxc_ast::AstKind::CallExpression(call) => {
                let key = self.member_key(&call.callee);
                if self.tables.is_sink(key) {
                    let arg = call
                        .arguments
                        .get(self.tables.sink_arg_index)
                        .or_else(|| call.arguments.first());
                    let mut extra = Vec::new();
                    if let Some(chain) = arg
                        .and_then(|a| a.as_expression())
                        .and_then(|e| self.eval(e, state, &mut extra))
                    {
                        // 证据链 = 污染链 + 混合实参中「已尝试清洗」的痕迹 + sink
                        let mut full = chain;
                        full.extend(extra);
                        full.push(event(EventKind::Sink, key, call.span.start));
                        let span: Span = call.span;
                        // 回边不动点会重复进块 → 按 offset 去重（spike ⑤ 教训 #3）
                        if !self.hits.iter().any(|h| h.span.start == span.start) {
                            self.hits.push(SinkHit {
                                span,
                                func: (key.0.to_string(), key.1.to_string()),
                                events: full,
                            });
                        }
                    }
                }
                // 回调迭代传播（v0 补齐④）：容器污染 → 回调参数继承污染
                // （files.map(f => …) 的 f）。函数体在 CFG 中是独立流（与调用点
                // 无边）→ 以派生态即时重放体内节点；sink 按 offset 去重保证
                // 重放与不动点重复进入不重复报告。
                if let Expression::StaticMemberExpression(m) = &call.callee {
                    if CALLBACK_ITER_METHODS.contains(&m.property.name.as_str()) {
                        let mut probe = Vec::new();
                        if let Some(chain) = self.eval(&m.object, state, &mut probe) {
                            if let Some(cb) = call.arguments.first().and_then(|a| a.as_expression())
                            {
                                self.replay_callback_body(cb, chain, state);
                            }
                        }
                    }
                }
            }
            // for (const f of <tainted>) → 迭代变量继承污染（readdir 消费主形态）
            oxc_ast::AstKind::ForOfStatement(fo) => {
                let mut extra = Vec::new();
                if let Some(chain) = self.eval(&fo.right, state, &mut extra) {
                    if let ForStatementLeft::VariableDeclaration(vd) = &fo.left {
                        for decl in &vd.declarations {
                            if let BindingPattern::BindingIdentifier(bi) = &decl.id {
                                state.taint(bi.symbol_id(), chain.clone());
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// 回调函数体重放（v0 补齐④）：容器污染 → 回调参数继承 → 以派生态重放体内
    /// 节点（体内传播/清洗/sink 全部复用 process_node 主逻辑）。体内对外层变量的
    /// 赋值（`files.forEach(f => { acc = f })`）随派生态回流外层。
    fn replay_callback_body(
        &mut self,
        cb: &'a Expression<'a>,
        chain: Vec<PathEvent>,
        state: &mut BlockState,
    ) {
        let (params, body_span) = match cb {
            Expression::ArrowFunctionExpression(arrow) => (&arrow.params, arrow.body.span()),
            Expression::FunctionExpression(func) => match &func.body {
                Some(body) => (&func.params, body.span),
                None => return,
            },
            _ => return,
        };
        // 参数继承（含解构参数/rest）：写入当前块状态——若 CFG 将函数体内联于
        // 同块则后续节点自然生效；独立流场景由下方派生态重放兜底
        for p in &params.items {
            self.taint_binding_pattern(&p.pattern, &chain, state);
        }
        if let Some(rest) = &params.rest {
            self.taint_binding_pattern(&rest.rest.argument, &chain, state);
        }
        // 派生态 = 外层污染 + 回调参数；重放函数体内全部节点（AST pre-order ≈ 源码序）
        let mut inner = state.clone();
        let body_ids: Vec<u32> = self
            .ctx
            .semantic()
            .nodes()
            .iter_enumerated()
            .filter(|(_, node)| {
                let s = node.kind().span();
                s.start >= body_span.start && s.end <= body_span.end
            })
            .map(|(nid, _)| nid.index() as u32)
            .collect();
        for nid in body_ids {
            self.process_node(nid, &mut inner);
        }
        // 回流：体内新污染的符号（外层闭包变量赋值形态）合并回外层状态
        for sym in &inner.syms {
            if !state.syms.contains(sym) {
                if let Some(ch) = inner.chain_of(*sym) {
                    state.taint(*sym, ch.clone());
                }
            }
        }
    }

    /// 表达式临时污染判定：Some(chain) = 污染（chain 为到该表达式的证据链）。
    /// sanitizer 事件即使最终清洗（返回 None）也会记入 events——混合实参
    /// `join(tainted, basename(x))` 的报告链能看到「已尝试清洗」的痕迹。
    fn eval(
        &self,
        expr: &'a Expression<'a>,
        state: &BlockState,
        events: &mut Vec<PathEvent>,
    ) -> Option<Vec<PathEvent>> {
        match expr {
            // TS 类型语法包装剥离（M3）：`query.to as string` / `x!` / `(x)` 不改变值语义，
            // 污点穿透——juice-shop redirect 埋洞实参是 `query.to as string` 形态
            Expression::TSAsExpression(t) => self.eval(&t.expression, state, events),
            Expression::TSSatisfiesExpression(t) => self.eval(&t.expression, state, events),
            Expression::TSNonNullExpression(t) => self.eval(&t.expression, state, events),
            Expression::TSInstantiationExpression(t) => self.eval(&t.expression, state, events),
            Expression::ParenthesizedExpression(p) => self.eval(&p.expression, state, events),
            Expression::Identifier(ident) => {
                let sid = self.sym_of_ref(ident.reference_id())?;
                state.chain_of(sid).cloned().or_else(|| {
                    // 污染但无链（跨块合并裁剪）——占位链保证报告仍可发
                    state.syms.contains(&sid).then(Vec::new)
                })
            }
            Expression::CallExpression(call) => {
                let key = self.member_key(&call.callee);
                match self.tables.member_kind(key) {
                    Some(EventKind::Source) => {
                        // source 事件只进返回链（链头）。
                        // ⚠️ 不做「readdir 实参字面量 → 非 source」优化（M2.7 曾试，
                        // 已撤回）：uploads/tmp 等目录名常量但内容用户可控的真洞
                        // 会被漏报——静态上无法区分静态目录与动态内容目录，
                        // vulnCodeFixes 类误报是 readdir-source 保守近似的固有代价
                        Some(vec![event(EventKind::Source, key, call.span.start)])
                    }
                    Some(EventKind::Propagation) => {
                        let mut merged: Option<Vec<PathEvent>> = None;
                        for a in &call.arguments {
                            if let Some(e) = a.as_expression() {
                                if let Some(chain) = self.eval(e, state, events) {
                                    merged.get_or_insert_with(Vec::new).extend(chain);
                                }
                            }
                        }
                        // 传播事件只进返回链（不写共享 events——sink 侧合并会重复）
                        merged.map(|mut chain| {
                            chain.push(event(EventKind::Propagation, key, call.span.start));
                            chain
                        })
                    }
                    Some(EventKind::Sanitizer) => {
                        // 实参污染才记 sanitizer 事件（清洗动作发生在污染流上）
                        let tainted = call.arguments.first().and_then(|a| {
                            a.as_expression().and_then(|e| {
                                let mut probe = Vec::new();
                                let r = self.eval(e, state, &mut probe);
                                if r.is_some() {
                                    events.push(event(EventKind::Sanitizer, key, call.span.start));
                                }
                                r
                            })
                        });
                        let _ = tainted; // basename 结果恒洁净
                        None
                    }
                    _ => None,
                }
            }
            // 成员表达式形态 source（FR-303 后端扩展）：`req.query` / `req.body` 访问即污染。
            // 链上任意相邻段对命中即算（req.query.id → (req,query) ✓，(query,name) ✗ 不影响）
            Expression::StaticMemberExpression(_) => {
                let mut pairs: Vec<(&str, &str)> = Vec::new();
                let mut cur = expr;
                while let Expression::StaticMemberExpression(m) = cur {
                    match &m.object {
                        Expression::Identifier(i) => {
                            pairs.push((i.name.as_str(), m.property.name.as_str()))
                        }
                        Expression::StaticMemberExpression(inner) => {
                            pairs.push((inner.property.name.as_str(), m.property.name.as_str()))
                        }
                        _ => {}
                    }
                    cur = &m.object;
                }
                for pair in &pairs {
                    if self.tables.member_kind(*pair) == Some(EventKind::Source) {
                        return Some(vec![event(
                            EventKind::Source,
                            *pair,
                            oxc_span::GetSpan::span(expr).start,
                        )]);
                    }
                }
                // 解构请求作用域回退（M3）：`({ query }: Request)` 解构后 `query.to` 的
                // 相邻段对是 (query,to)，member 表不收录任意属性名——以链根短名命中
                // REQUEST_SCOPE_NAMES 判定 source。仅在规则配置了 member_sources 时生效
                // （该字段是「外部请求输入」语义标志，avoid 影响纯 fs 型规则）。
                if !self.tables.member_sources.is_empty() {
                    if let Expression::StaticMemberExpression(m) = expr {
                        if let Expression::Identifier(root) = &m.object {
                            if REQUEST_SCOPE_NAMES.contains(&root.name.as_str()) {
                                return Some(vec![event(
                                    EventKind::Source,
                                    (root.name.as_str(), m.property.name.as_str()),
                                    oxc_span::GetSpan::span(expr).start,
                                )]);
                            }
                        }
                    }
                }
                None
            }
            // files[i]：索引访问继承容器污染
            Expression::ComputedMemberExpression(m) => self.eval(&m.object, state, events),
            // options 对象形态（v0 补齐③，no-ssrf 复核清单项）：任一 URL 语义键
            // （url/uri/baseURL/hostname）的 value 污染 → 整个对象视为污染
            Expression::ObjectExpression(obj) => {
                for prop in &obj.properties {
                    let ObjectPropertyKind::ObjectProperty(p) = prop else {
                        continue;
                    };
                    let is_url_key = p
                        .key
                        .static_name()
                        .is_some_and(|name| URL_KEYS.contains(&name.as_ref()));
                    if is_url_key {
                        if let Some(mut chain) = self.eval(&p.value, state, events) {
                            chain.push(PathEvent {
                                kind: "propagation",
                                node: "options-object".into(),
                                offset: obj.span.start,
                                line: 0,
                                column: 0,
                            });
                            return Some(chain);
                        }
                    }
                }
                None
            }
            // `${dir}/${f}`——模板串传播点记入证据链（平台研判依赖传播节点）
            Expression::TemplateLiteral(t) => {
                // 锚定清洁（anchored_concat_clean）：`/user/${id}` 首静态段锚定路径
                if self.tables.anchored_concat_clean && TaintTables::is_anchored_prefix(expr) {
                    return None;
                }
                let mut merged: Option<Vec<PathEvent>> = None;
                for e in &t.expressions {
                    if let Some(chain) = self.eval(e, state, events) {
                        merged.get_or_insert_with(Vec::new).extend(chain);
                    }
                }
                merged.map(|mut chain| {
                    chain.push(PathEvent {
                        kind: "propagation",
                        node: "template-literal".into(),
                        offset: t.span.start,
                        line: 0,
                        column: 0,
                    });
                    chain
                })
            }
            // dir + '/' + f——字符串拼接传播点
            Expression::BinaryExpression(b) => {
                // 锚定清洁（anchored_concat_clean）：`'/user/' + id` 左字面量锚定路径
                if self.tables.anchored_concat_clean && TaintTables::is_anchored_prefix(&b.left) {
                    return None;
                }
                let l = self.eval(&b.left, state, events);
                let r = self.eval(&b.right, state, events);
                let mut merged = match (l, r) {
                    (Some(mut a), Some(b)) => {
                        a.extend(b);
                        Some(a)
                    }
                    (Some(a), None) | (None, Some(a)) => Some(a),
                    (None, None) => None,
                };
                if let Some(chain) = &mut merged {
                    chain.push(PathEvent {
                        kind: "propagation",
                        node: "concat".into(),
                        offset: b.span.start,
                        line: 0,
                        column: 0,
                    });
                }
                merged
            }
            _ => None,
        }
    }

    fn kind(&self, node_idx: u32) -> oxc_ast::AstKind<'a> {
        self.ctx.kind_of(node_idx)
    }

    fn sym_of_ref(&self, rid: oxc_syntax::reference::ReferenceId) -> Option<SymbolId> {
        self.ctx.sym_of_ref(rid)
    }
}
