//! 表达式污点求值 + 节点处理/回调重放（`Analyzer`）。
//! O1b：字段/属性敏感污点值（TaintFact）、局部函数一层摘要/副作用重放、JSX 语义。
//! 规则表策略仅经 `TaintTables` 注入；本模块不包含任何具体规则 id/表。

use std::collections::BTreeSet;

use oxc_ast::ast::{
    ArrowFunctionBody, AssignmentTarget, BindingPattern, CallExpression, Expression,
    ForStatementLeft, JSXAttribute, JSXAttributeItem, JSXAttributeName, JSXAttributeValue,
    JSXChild, JSXElement, JSXExpression, JSXExpressionContainer, JSXFragment, ObjectPropertyKind,
};
use oxc_ast::AstKind;
use oxc_span::{GetSpan, Span};
use oxc_syntax::symbol::SymbolId;

use super::interproc::{instantiate_return_facts, instantiate_sink_chain, parse_param_marker};
use super::resolve::{
    dom_sink_target, jsx_attribute_target, resolve_call_target, resolve_member_source,
    CALLBACK_ITER_METHODS, URL_KEYS,
};
use super::state::{
    collapse_to_whole, merge_fact_chains, normalize_facts, BlockState, FieldPath, TaintFact,
    TaintValue,
};
use super::{event_owned, EventKind, InterprocEnv, SinkHit, TaintTables, MAX_CALLBACK_DEPTH};
use crate::context::FileContext;
use crate::context::{FrameworkIndex, LocalFunctionIndex};
use crate::protocol::PathEvent;

pub(crate) struct Analyzer<'a, 't> {
    pub(crate) ctx: &'a FileContext<'a>,
    pub(crate) tables: &'t TaintTables,
    pub(crate) framework: &'a FrameworkIndex,
    pub(crate) local_fns: &'a LocalFunctionIndex,
    /// 局部函数重放深度（0 = 顶层；>0 时不再展开局部函数调用：仅同文件一层，递归截断）
    pub(crate) call_depth: u8,
    /// 回调体重放递归深度（O5：嵌套 map/forEach 回调上限 MAX_CALLBACK_DEPTH）
    pub(crate) callback_depth: usize,
    /// 当前 CFG 块内已重放过的局部调用点（span.start）→ 避免 eval 与 process_node 重复执行
    pub(crate) processed_local_calls: BTreeSet<u32>,
    pub(crate) hits: Vec<SinkHit>,
    /// O1c 跨文件摘要环境（None = 纯过程内分析，行为与 O1b 完全一致）
    pub(crate) interproc: Option<&'t InterprocEnv>,
}

fn project_member(facts: &[TaintFact], key: &str) -> TaintValue {
    let mut out = Vec::new();
    for fact in facts {
        if fact.path.is_whole() {
            out.push(fact.clone());
            continue;
        }
        if fact.path.0.first().map(String::as_str) == Some(key) {
            let remaining = fact.path.0[1..].to_vec();
            out.push(TaintFact {
                path: FieldPath::from_segments(remaining),
                chain: fact.chain.clone(),
            });
        }
    }
    normalize_facts(out)
}

fn bind_pattern_facts(pattern: &BindingPattern, facts: &[TaintFact], state: &mut BlockState) {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => {
            if let Some(sym) = bi.symbol_id.get() {
                state.taint_facts(sym, facts);
            }
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                if let Some(key) = prop.key.static_name() {
                    let projected = project_member(facts, &key);
                    bind_pattern_facts(&prop.value, &projected, state);
                } else if !facts.is_empty() {
                    let whole = collapse_to_whole(facts);
                    bind_pattern_facts(&prop.value, &whole, state);
                }
            }
            if let Some(rest) = &obj.rest {
                if !facts.is_empty() {
                    let whole = collapse_to_whole(facts);
                    bind_pattern_facts(&rest.argument, &whole, state);
                }
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            if facts.is_empty() {
                return;
            }
            let whole = collapse_to_whole(facts);
            for elem in arr.elements.iter().flatten() {
                bind_pattern_facts(elem, &whole, state);
            }
            if let Some(rest) = &arr.rest {
                bind_pattern_facts(&rest.argument, &whole, state);
            }
        }
        BindingPattern::AssignmentPattern(ap) => {
            bind_pattern_facts(&ap.left, facts, state);
        }
    }
}

fn collect_pattern_symbols(pattern: &BindingPattern, symbols: &mut BTreeSet<u32>) {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => {
            if let Some(sym) = bi.symbol_id.get() {
                symbols.insert(sym.index() as u32);
            }
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                collect_pattern_symbols(&prop.value, symbols);
            }
            if let Some(rest) = &obj.rest {
                collect_pattern_symbols(&rest.argument, symbols);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for elem in arr.elements.iter().flatten() {
                collect_pattern_symbols(elem, symbols);
            }
            if let Some(rest) = &arr.rest {
                collect_pattern_symbols(&rest.argument, symbols);
            }
        }
        BindingPattern::AssignmentPattern(ap) => collect_pattern_symbols(&ap.left, symbols),
    }
}

fn clear_pattern_symbols(
    pattern: &BindingPattern,
    state: &mut BlockState,
    symbols: &mut BTreeSet<u32>,
) {
    match pattern {
        BindingPattern::BindingIdentifier(bi) => {
            if let Some(sym) = bi.symbol_id.get() {
                state.clear_symbol(sym);
                symbols.insert(sym.index() as u32);
            }
        }
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                clear_pattern_symbols(&prop.value, state, symbols);
            }
            if let Some(rest) = &obj.rest {
                clear_pattern_symbols(&rest.argument, state, symbols);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for elem in arr.elements.iter().flatten() {
                clear_pattern_symbols(elem, state, symbols);
            }
            if let Some(rest) = &arr.rest {
                clear_pattern_symbols(&rest.argument, state, symbols);
            }
        }
        BindingPattern::AssignmentPattern(ap) => clear_pattern_symbols(&ap.left, state, symbols),
    }
}

fn jsx_attribute_name<'a>(attr: &'a JSXAttribute<'a>) -> Option<&'a str> {
    match &attr.name {
        JSXAttributeName::Identifier(id) => Some(id.name.as_str()),
        JSXAttributeName::NamespacedName(_) => None,
    }
}

impl<'a, 't> Analyzer<'a, 't> {
    pub(crate) fn begin_block(&mut self) {
        self.processed_local_calls.clear();
    }

    pub(crate) fn process_node(&mut self, node_idx: u32, state: &mut BlockState) {
        // (visibility pub(crate): O1c 摘要计算复用)
        match self.kind(node_idx) {
            // const x = <tainted> / const { a } = <tainted> / const [x] = <tainted>
            AstKind::VariableDeclarator(vd) => {
                if let Some(init) = &vd.init {
                    let mut extra = Vec::new();
                    let facts = self.eval(init, state, &mut extra);
                    if !facts.is_empty() {
                        bind_pattern_facts(&vd.id, &facts, state);
                    }
                }
            }
            // x = <tainted>；obj.prop = <tainted>；DOM innerHTML/outerHTML sink
            AstKind::AssignmentExpression(assign) => {
                let mut extra = Vec::new();
                let facts = self.eval(&assign.right, state, &mut extra);
                match &assign.left {
                    AssignmentTarget::AssignmentTargetIdentifier(ident) => {
                        if let Some(sid) = self.sym_of_ref(ident.reference_id()) {
                            state.taint_facts(sid, &facts);
                        }
                    }
                    AssignmentTarget::StaticMemberExpression(member) => {
                        let prop = member.property.name.as_str();
                        let target = dom_sink_target(prop);
                        if self.tables.is_sink_resolved(&target) && !facts.is_empty() {
                            let (obj, func) = TaintTables::resolved_display(&target);
                            let chain = merge_fact_chains(&facts).unwrap_or_default();
                            self.record_sink(assign.span, (obj, func), chain, assign.span.start);
                        }
                        if let Expression::Identifier(base) = &member.object {
                            if let Some(sid) = self.sym_of_ref(base.reference_id()) {
                                for fact in &facts {
                                    let path = fact.path.prefixed(prop);
                                    state.taint_at(sid, path, fact.chain.clone());
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            // sink 检查：绑定解析后的目标（模块/全局/框架/合成 JSX/DOM）——参数位由表配置
            AstKind::CallExpression(call) => {
                let target = resolve_call_target(self.ctx, self.framework, &call.callee);
                if let Some(target) = &target {
                    if self.tables.is_sink_resolved(target) {
                        let (obj, func) = TaintTables::resolved_display(target);
                        let arg = call
                            .arguments
                            .get(self.tables.sink_arg_index)
                            .or_else(|| call.arguments.first())
                            .and_then(|a| a.as_expression());
                        if let Some(arg) = arg {
                            let mut extra = Vec::new();
                            let facts = self.sink_facts(arg, state, &mut extra);
                            if !facts.is_empty() {
                                let mut chain = merge_fact_chains(&facts).unwrap_or_default();
                                chain.extend(extra);
                                self.record_sink(call.span, (obj, func), chain, call.span.start);
                            }
                        }
                    }
                } else if self
                    .eval_imported_call(call, state, &mut Vec::new())
                    .is_none()
                {
                    // 局部函数副作用（sink 在函数体内）一层重放；返回值由 eval 路径消费
                    let _ = self.apply_local_function_call(call, state, &mut Vec::new());
                }
                // 回调迭代传播：容器污染 → 回调参数继承污染（span 索引重放函数体）
                if let Expression::StaticMemberExpression(m) = &call.callee {
                    if CALLBACK_ITER_METHODS.contains(&m.property.name.as_str()) {
                        let mut probe = Vec::new();
                        let facts = self.eval(&m.object, state, &mut probe);
                        if !facts.is_empty() {
                            if let Some(cb) = call.arguments.first().and_then(|a| a.as_expression())
                            {
                                let whole = collapse_to_whole(&facts);
                                self.replay_callback_body(cb, &whole, state);
                            }
                        }
                    }
                }
            }
            // new Function(<tainted>) 等构造型 sink
            AstKind::NewExpression(ne) => {
                if let Some(target) = resolve_call_target(self.ctx, self.framework, &ne.callee) {
                    if self.tables.is_sink_resolved(&target) {
                        let (obj, func) = TaintTables::resolved_display(&target);
                        let arg = ne
                            .arguments
                            .get(self.tables.sink_arg_index)
                            .or_else(|| ne.arguments.first())
                            .and_then(|a| a.as_expression());
                        if let Some(arg) = arg {
                            let mut extra = Vec::new();
                            let facts = self.sink_facts(arg, state, &mut extra);
                            if !facts.is_empty() {
                                let mut chain = merge_fact_chains(&facts).unwrap_or_default();
                                chain.extend(extra);
                                self.record_sink(ne.span, (obj, func), chain, ne.span.start);
                            }
                        }
                    }
                }
            }
            // JSX 属性 sink（React dangerouslySetInnerHTML 等）
            AstKind::JSXAttribute(attr) => {
                if let Some(name) = jsx_attribute_name(attr) {
                    let target = jsx_attribute_target(name);
                    if self.tables.is_sink_resolved(&target) {
                        let mut extra = Vec::new();
                        let facts = self.eval_jsx_sink_value(attr, name, state, &mut extra);
                        if !facts.is_empty() {
                            let (obj, func) = TaintTables::resolved_display(&target);
                            let mut chain = merge_fact_chains(&facts).unwrap_or_default();
                            chain.extend(extra);
                            self.record_sink(attr.span, (obj, func), chain, attr.span.start);
                        }
                    }
                }
            }
            // for (const f of <tainted>) → 迭代变量继承污染（容器级保守）
            AstKind::ForOfStatement(fo) => {
                let mut extra = Vec::new();
                let facts = self.eval(&fo.right, state, &mut extra);
                if !facts.is_empty() {
                    let whole = collapse_to_whole(&facts);
                    if let ForStatementLeft::VariableDeclaration(vd) = &fo.left {
                        for decl in &vd.declarations {
                            bind_pattern_facts(&decl.id, &whole, state);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn record_sink(
        &mut self,
        span: Span,
        func: (String, String),
        mut chain: Vec<PathEvent>,
        offset: u32,
    ) {
        chain.push(event_owned(EventKind::Sink, &func.0, &func.1, offset));
        if !self
            .hits
            .iter()
            .any(|h| h.file.is_none() && h.span.start == span.start)
        {
            self.hits.push(SinkHit {
                span,
                func,
                events: chain,
                file: None,
                line: None,
                column: None,
            });
        }
    }

    fn record_remote_hit(
        &mut self,
        file: String,
        line: u32,
        column: u32,
        span: Span,
        func: (String, String),
        events: Vec<PathEvent>,
    ) {
        if self
            .hits
            .iter()
            .any(|h| h.file.as_deref() == Some(file.as_str()) && h.span.start == span.start)
        {
            return;
        }
        self.hits.push(SinkHit {
            span,
            func,
            events,
            file: Some(file),
            line: Some(line),
            column: Some(column),
        });
    }

    /// O1c：本地 import 调用 → 实例化摘要（返回值 / sink 效果）。
    /// 返回 None 表示不是可解析的本地模块调用（保持原局部函数重放路径）。
    fn eval_imported_call(
        &mut self,
        call: &'a CallExpression<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> Option<TaintValue> {
        let env = self.interproc?;
        let (summary, export_name) = env.lookup_call(self.ctx, call)?;
        let mut args: Vec<TaintValue> = Vec::new();
        for arg in &call.arguments {
            match arg {
                oxc_ast::ast::Argument::SpreadElement(sp) => {
                    let facts = self.eval(&sp.argument, state, events);
                    args.push(collapse_to_whole(&facts));
                }
                _ => {
                    if let Some(expr) = arg.as_expression() {
                        let mut side = Vec::new();
                        let facts = self.eval(expr, state, &mut side);
                        args.push(facts);
                    } else {
                        args.push(Vec::new());
                    }
                }
            }
        }

        for sink in &summary.sinks {
            let call_ev = PathEvent {
                kind: "propagation",
                node: format!("call {export_name}"),
                offset: call.span.start,
                line: 0,
                column: 0,
                file: None,
            };
            if let Some(chain) = instantiate_sink_chain(&sink.events, &args, call_ev) {
                self.record_remote_hit(
                    sink.file.clone(),
                    sink.line,
                    sink.column,
                    sink.span,
                    sink.func.clone(),
                    chain,
                );
            }
        }

        let mut out: TaintValue = Vec::new();
        for fact in &summary.returns {
            let has_marker = fact.chain.iter().any(|ev| parse_param_marker(ev).is_some());
            if has_marker {
                out.extend(instantiate_return_facts(fact, &args));
            } else {
                out.push(fact.clone());
            }
        }
        Some(normalize_facts(out))
    }

    fn sink_facts(
        &mut self,
        arg: &'a Expression<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        let facts = self.eval(arg, state, events);
        if !self.tables.options_url_keys {
            return facts;
        }
        facts
            .into_iter()
            .filter(|fact| {
                fact.path.is_whole()
                    || fact
                        .path
                        .0
                        .first()
                        .is_some_and(|seg| URL_KEYS.contains(&seg.as_str()))
            })
            .collect()
    }

    /// 回调函数体重放：容器污染 → 回调参数继承 → 以派生态重放体内节点。
    /// 嵌套回调递归深度上限 `MAX_CALLBACK_DEPTH`（O5：超限保守截断，防栈溢出）。
    fn replay_callback_body(
        &mut self,
        cb: &'a Expression<'a>,
        facts: &[TaintFact],
        state: &mut BlockState,
    ) {
        if self.callback_depth >= MAX_CALLBACK_DEPTH {
            return;
        }
        let (params, body_span) = match cb {
            Expression::ArrowFunctionExpression(arrow) => (&arrow.params, arrow.body.span()),
            Expression::FunctionExpression(func) => match &func.body {
                Some(body) => (&func.params, body.span),
                None => return,
            },
            _ => return,
        };
        // 回调参数是回调局部符号：只注入派生态，重放结束不回写外层状态，
        // 避免顶层 block_nodes 线性遍历后续嵌套回调时绕过嵌套深度限制。
        let mut inner = state.clone();
        let mut callback_symbols: BTreeSet<u32> = BTreeSet::new();
        for p in &params.items {
            bind_pattern_facts(&p.pattern, facts, &mut inner);
            collect_pattern_symbols(&p.pattern, &mut callback_symbols);
        }
        if let Some(rest) = &params.rest {
            bind_pattern_facts(&rest.rest.argument, facts, &mut inner);
            collect_pattern_symbols(&rest.rest.argument, &mut callback_symbols);
        }
        self.callback_depth += 1;
        for nid in self.ctx.nodes_in_span(body_span) {
            self.process_node(nid, &mut inner);
        }
        self.callback_depth -= 1;
        state.merge_excluding(&inner, &callback_symbols);
    }

    /// 局部函数一层重放：参数←实参污点，执行体内节点（副作用 sink/外层赋值），返回返回污点。
    fn apply_local_function_call(
        &mut self,
        call: &'a CallExpression<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        if self.call_depth >= 1 {
            return Vec::new(); // 仅同文件一层；递归/嵌套调用截断
        }
        let Expression::Identifier(callee) = &call.callee else {
            return Vec::new();
        };
        let Some(sym) = self.sym_of_ref(callee.reference_id()) else {
            return Vec::new();
        };
        let Some(fn_node) = self.local_fns.node_of(sym) else {
            return Vec::new();
        };
        // 同一 CFG 块内父表达式 eval 与该 CallExpression 节点都会触达局部调用；
        // 仅首次执行（跨 worklist 迭代由 begin_block 重置，参数污点增长后仍可重算）。
        if self.call_depth == 0 && !self.processed_local_calls.insert(call.span.start) {
            return Vec::new();
        }

        let mut arg_values: Vec<TaintValue> = Vec::new();
        for arg in &call.arguments {
            match arg {
                oxc_ast::ast::Argument::SpreadElement(sp) => {
                    let facts = self.eval(&sp.argument, state, events);
                    arg_values.push(collapse_to_whole(&facts));
                }
                _ => {
                    if let Some(expr) = arg.as_expression() {
                        arg_values.push(self.eval(expr, state, events));
                    } else {
                        arg_values.push(Vec::new());
                    }
                }
            }
        }

        let (params, body_span, expr_body) = match self.ctx.kind_of(fn_node) {
            AstKind::Function(func) => {
                let Some(body) = &func.body else {
                    return Vec::new();
                };
                (&func.params, body.span, None)
            }
            AstKind::ArrowFunctionExpression(arrow) => {
                if let Some(expr) = arrow.body.as_expression() {
                    (&arrow.params, expr.span(), Some(expr))
                } else if let ArrowFunctionBody::FunctionBody(body) = &arrow.body {
                    (&arrow.params, body.span, None)
                } else {
                    return Vec::new();
                }
            }
            _ => return Vec::new(),
        };

        let mut inner = state.clone();
        let mut local_symbols: BTreeSet<u32> = BTreeSet::new();
        for item in &params.items {
            clear_pattern_symbols(&item.pattern, &mut inner, &mut local_symbols);
        }
        if let Some(rest) = &params.rest {
            clear_pattern_symbols(&rest.rest.argument, &mut inner, &mut local_symbols);
        }
        for nid in self.ctx.nodes_in_span(body_span) {
            if let AstKind::BindingIdentifier(bi) = self.ctx.kind_of(nid) {
                if let Some(local) = bi.symbol_id.get() {
                    inner.clear_symbol(local);
                    local_symbols.insert(local.index() as u32);
                }
            }
        }

        for (idx, item) in params.items.iter().enumerate() {
            let facts = arg_values.get(idx).cloned().unwrap_or_default();
            bind_pattern_facts(&item.pattern, &facts, &mut inner);
        }
        if let Some(rest) = &params.rest {
            let facts = if arg_values.len() > params.items.len() {
                collapse_to_whole(
                    &arg_values[params.items.len()..]
                        .iter()
                        .flatten()
                        .cloned()
                        .collect::<Vec<_>>(),
                )
            } else {
                Vec::new()
            };
            bind_pattern_facts(&rest.rest.argument, &facts, &mut inner);
        }

        self.call_depth += 1;
        let mut returned: TaintValue = Vec::new();
        let mut body_events: Vec<PathEvent> = Vec::new();
        if let Some(expr) = expr_body {
            for nid in self.ctx.nodes_in_span(body_span) {
                self.process_node(nid, &mut inner);
            }
            returned = self.eval(expr, &mut inner, &mut body_events);
        } else {
            for nid in self.ctx.nodes_in_span(body_span) {
                if let AstKind::ReturnStatement(ret) = self.ctx.kind_of(nid) {
                    if let Some(arg) = &ret.argument {
                        returned.extend(self.eval(arg, &mut inner, &mut body_events));
                    }
                } else {
                    self.process_node(nid, &mut inner);
                }
            }
        }
        self.call_depth -= 1;
        if !body_events.is_empty() {
            for fact in &mut returned {
                fact.chain.extend(body_events.clone());
            }
        }

        state.merge_excluding(&inner, &local_symbols);
        normalize_facts(returned)
    }

    /// 表达式污点求值（O1b：返回字段敏感污染值；空 Vec = 清洁）。
    pub(crate) fn eval(
        &mut self,
        expr: &'a Expression<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        match expr {
            // TS 类型语法包装剥离（M3）：`query.to as string` / `x!` / `(x)` 不改变值语义
            Expression::TSAsExpression(t) => self.eval(&t.expression, state, events),
            Expression::TSSatisfiesExpression(t) => self.eval(&t.expression, state, events),
            Expression::TSNonNullExpression(t) => self.eval(&t.expression, state, events),
            Expression::TSInstantiationExpression(t) => self.eval(&t.expression, state, events),
            Expression::ParenthesizedExpression(p) => self.eval(&p.expression, state, events),
            Expression::Identifier(ident) => {
                let Some(sid) = self.sym_of_ref(ident.reference_id()) else {
                    return Vec::new();
                };
                state.facts_of(sid)
            }
            Expression::CallExpression(call) => {
                if let Some(target) = resolve_call_target(self.ctx, self.framework, &call.callee) {
                    let (obj, func) = TaintTables::resolved_display(&target);
                    match self.tables.resolved_kind(&target) {
                        Some(EventKind::Source) => {
                            vec![TaintFact::whole(vec![event_owned(
                                EventKind::Source,
                                &obj,
                                &func,
                                call.span.start,
                            )])]
                        }
                        Some(EventKind::Propagation) => {
                            let mut merged: TaintValue = Vec::new();
                            for a in &call.arguments {
                                if let Some(e) = a.as_expression() {
                                    merged.extend(self.eval(e, state, events));
                                }
                            }
                            if merged.is_empty() {
                                return Vec::new();
                            }
                            let mut chain = merge_fact_chains(&merged).unwrap_or_default();
                            chain.push(event_owned(
                                EventKind::Propagation,
                                &obj,
                                &func,
                                call.span.start,
                            ));
                            vec![TaintFact::whole(chain)]
                        }
                        Some(EventKind::Sanitizer) => {
                            if let Some(arg) =
                                call.arguments.first().and_then(|a| a.as_expression())
                            {
                                let mut probe = Vec::new();
                                let facts = self.eval(arg, state, &mut probe);
                                if !facts.is_empty() {
                                    events.push(event_owned(
                                        EventKind::Sanitizer,
                                        &obj,
                                        &func,
                                        call.span.start,
                                    ));
                                }
                            }
                            Vec::new()
                        }
                        _ => Vec::new(),
                    }
                } else if let Some(returned) = self.eval_imported_call(call, state, events) {
                    returned
                } else {
                    self.apply_local_function_call(call, state, events)
                }
            }
            Expression::NewExpression(_) => Vec::new(),
            // 成员表达式形态 source（O1a 作用域校验）或普通字段投影（O1b 字段敏感）
            Expression::StaticMemberExpression(m) => {
                if let Some((obj, func)) =
                    resolve_member_source(self.ctx, self.framework, expr, self.tables)
                {
                    return vec![TaintFact::whole(vec![event_owned(
                        EventKind::Source,
                        &obj,
                        &func,
                        expr.span().start,
                    )])];
                }
                let base = self.eval(&m.object, state, events);
                project_member(&base, m.property.name.as_str())
            }
            // 动态索引访问 files[i]：容器污染保守继承（动态键默认保守）
            Expression::ComputedMemberExpression(m) => {
                let base = self.eval(&m.object, state, events);
                collapse_to_whole(&base)
            }
            // 对象字面量：字段敏感事实（前缀字段键）；URL_KEYS 键保留 options-object 传播事件
            Expression::ObjectExpression(obj) => {
                let mut facts: TaintValue = Vec::new();
                for prop in &obj.properties {
                    match prop {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            if p.computed {
                                let value = self.eval(&p.value, state, events);
                                if !value.is_empty() {
                                    facts.extend(collapse_to_whole(&value));
                                }
                                continue;
                            }
                            let Some(key) = p.key.static_name() else {
                                continue;
                            };
                            let value = self.eval(&p.value, state, events);
                            if value.is_empty() {
                                continue;
                            }
                            let is_url_key = URL_KEYS.contains(&key.as_ref());
                            for mut fact in value {
                                fact.path = fact.path.prefixed(&key);
                                if is_url_key {
                                    fact.chain.push(PathEvent {
                                        kind: "propagation",
                                        node: "options-object".into(),
                                        offset: obj.span.start,
                                        line: 0,
                                        column: 0,
                                        file: None,
                                    });
                                }
                                facts.push(fact);
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(sp) => {
                            let value = self.eval(&sp.argument, state, events);
                            facts.extend(value);
                        }
                    }
                }
                normalize_facts(facts)
            }
            // JSX 属性/子表达式传播（O1b）
            Expression::JSXElement(el) => self.eval_jsx_element(el, state, events),
            Expression::JSXFragment(fragment) => self.eval_jsx_fragment(fragment, state, events),
            // `${dir}/${f}`——模板串传播点记入证据链
            Expression::TemplateLiteral(t) => {
                if self.tables.anchored_concat_clean && TaintTables::is_anchored_prefix(expr) {
                    return Vec::new();
                }
                let mut merged: TaintValue = Vec::new();
                for e in &t.expressions {
                    merged.extend(self.eval(e, state, events));
                }
                if merged.is_empty() {
                    return Vec::new();
                }
                let mut chain = merge_fact_chains(&merged).unwrap_or_default();
                chain.push(PathEvent {
                    kind: "propagation",
                    node: "template-literal".into(),
                    offset: t.span.start,
                    line: 0,
                    column: 0,
                    file: None,
                });
                vec![TaintFact::whole(chain)]
            }
            // dir + '/' + f——字符串拼接传播点
            Expression::BinaryExpression(b) => {
                if self.tables.anchored_concat_clean && TaintTables::is_anchored_prefix(&b.left) {
                    return Vec::new();
                }
                let l = self.eval(&b.left, state, events);
                let r = self.eval(&b.right, state, events);
                let mut merged: TaintValue = Vec::new();
                merged.extend(l);
                merged.extend(r);
                if merged.is_empty() {
                    return Vec::new();
                }
                let mut chain = merge_fact_chains(&merged).unwrap_or_default();
                chain.push(PathEvent {
                    kind: "propagation",
                    node: "concat".into(),
                    offset: b.span.start,
                    line: 0,
                    column: 0,
                    file: None,
                });
                vec![TaintFact::whole(chain)]
            }
            Expression::LogicalExpression(l) => {
                let mut facts = self.eval(&l.left, state, events);
                facts.extend(self.eval(&l.right, state, events));
                normalize_facts(facts)
            }
            Expression::ConditionalExpression(c) => {
                let mut facts = self.eval(&c.consequent, state, events);
                facts.extend(self.eval(&c.alternate, state, events));
                normalize_facts(facts)
            }
            _ => Vec::new(),
        }
    }

    fn eval_jsx_expression(
        &mut self,
        expr: &'a JSXExpression<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        match expr.as_expression() {
            Some(inner) => self.eval(inner, state, events),
            None => Vec::new(),
        }
    }

    fn eval_jsx_expression_container(
        &mut self,
        container: &'a JSXExpressionContainer<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        self.eval_jsx_expression(&container.expression, state, events)
    }

    fn eval_jsx_attribute_value(
        &mut self,
        value: &'a JSXAttributeValue<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        match value {
            JSXAttributeValue::ExpressionContainer(container) => {
                self.eval_jsx_expression_container(container, state, events)
            }
            JSXAttributeValue::Element(el) => self.eval_jsx_element(el, state, events),
            JSXAttributeValue::Fragment(fragment) => {
                self.eval_jsx_fragment(fragment, state, events)
            }
            JSXAttributeValue::StringLiteral(_) => Vec::new(),
        }
    }

    fn eval_jsx_element(
        &mut self,
        el: &'a JSXElement<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        let mut facts: TaintValue = Vec::new();
        for attr in &el.opening_element.attributes {
            match attr {
                JSXAttributeItem::Attribute(attr) => {
                    if let Some(value) = &attr.value {
                        facts.extend(self.eval_jsx_attribute_value(value, state, events));
                    }
                }
                JSXAttributeItem::SpreadAttribute(sp) => {
                    facts.extend(self.eval(&sp.argument, state, events));
                }
            }
        }
        for child in &el.children {
            match child {
                JSXChild::ExpressionContainer(container) => {
                    facts.extend(self.eval_jsx_expression_container(container, state, events));
                }
                JSXChild::Element(el) => facts.extend(self.eval_jsx_element(el, state, events)),
                JSXChild::Fragment(fragment) => {
                    facts.extend(self.eval_jsx_fragment(fragment, state, events));
                }
                JSXChild::Spread(spread) => {
                    facts.extend(self.eval(&spread.expression, state, events));
                }
                JSXChild::Text(_) => {}
            }
        }
        collapse_to_whole(&normalize_facts(facts))
    }

    fn eval_jsx_fragment(
        &mut self,
        fragment: &'a JSXFragment<'a>,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        let mut facts: TaintValue = Vec::new();
        for child in &fragment.children {
            match child {
                JSXChild::ExpressionContainer(container) => {
                    facts.extend(self.eval_jsx_expression_container(container, state, events));
                }
                JSXChild::Element(el) => facts.extend(self.eval_jsx_element(el, state, events)),
                JSXChild::Fragment(child) => {
                    facts.extend(self.eval_jsx_fragment(child, state, events));
                }
                JSXChild::Spread(spread) => {
                    facts.extend(self.eval(&spread.expression, state, events));
                }
                JSXChild::Text(_) => {}
            }
        }
        collapse_to_whole(&normalize_facts(facts))
    }

    fn eval_jsx_sink_value(
        &mut self,
        attr: &'a JSXAttribute,
        name: &str,
        state: &mut BlockState,
        events: &mut Vec<PathEvent>,
    ) -> TaintValue {
        let Some(value) = &attr.value else {
            return Vec::new();
        };
        let facts = match value {
            JSXAttributeValue::ExpressionContainer(container) => {
                let mut facts = self.eval_jsx_expression_container(container, state, events);
                if name == "dangerouslySetInnerHTML" {
                    facts = project_member(&facts, "__html");
                }
                facts
            }
            JSXAttributeValue::Element(el) => self.eval_jsx_element(el, state, events),
            JSXAttributeValue::Fragment(fragment) => {
                self.eval_jsx_fragment(fragment, state, events)
            }
            JSXAttributeValue::StringLiteral(_) => Vec::new(),
        };
        if self.tables.options_url_keys {
            facts
                .into_iter()
                .filter(|fact| {
                    fact.path.is_whole()
                        || fact
                            .path
                            .0
                            .first()
                            .is_some_and(|seg| URL_KEYS.contains(&seg.as_str()))
                })
                .collect()
        } else {
            facts
        }
    }

    fn kind(&self, node_idx: u32) -> AstKind<'a> {
        self.ctx.kind_of(node_idx)
    }

    fn sym_of_ref(&self, rid: oxc_syntax::reference::ReferenceId) -> Option<SymbolId> {
        self.ctx.sym_of_ref(rid)
    }
}
