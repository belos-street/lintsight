//! O1b 字段/属性敏感污点状态：
//! - 污染键 = `SymbolId` + `FieldPath`（有限深度 3；空路径 = 整个值污染）；
//! - 单调只增语义保留（子集判断/合并）→ CFG worklist 不动点收敛；
//! - 证据链按路径记录，合并取先到（确定性，M1-DR4）。

use std::collections::{BTreeMap, BTreeSet};

use oxc_syntax::symbol::SymbolId;

use crate::protocol::PathEvent;

/// 字段链最大深度（2~3 层；超深截断到该深度，保守合并到前缀字段）。
pub(crate) const MAX_FIELD_DEPTH: usize = 3;

#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct FieldPath(pub Vec<String>);

impl FieldPath {
    pub(crate) fn whole() -> Self {
        Self(Vec::new())
    }

    pub(crate) fn is_whole(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn from_segments(segments: Vec<String>) -> Self {
        let mut path = Self(segments);
        path.truncate();
        path
    }

    pub(crate) fn prefixed(&self, key: &str) -> Self {
        let mut segments = Vec::with_capacity(self.0.len() + 1);
        segments.push(key.to_string());
        segments.extend(
            self.0
                .iter()
                .take(MAX_FIELD_DEPTH.saturating_sub(1))
                .cloned(),
        );
        Self(segments)
    }

    fn truncate(&mut self) {
        if self.0.len() > MAX_FIELD_DEPTH {
            self.0.truncate(MAX_FIELD_DEPTH);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TaintFact {
    pub(crate) path: FieldPath,
    pub(crate) chain: Vec<PathEvent>,
}

impl TaintFact {
    pub(crate) fn whole(chain: Vec<PathEvent>) -> Self {
        Self {
            path: FieldPath::whole(),
            chain,
        }
    }
}

pub(crate) type TaintValue = Vec<TaintFact>;

/// 去重/裁剪：同路径保留先到链；若存在整值路径（空）则整值覆盖其余字段。
pub(crate) fn normalize_facts(facts: Vec<TaintFact>) -> TaintValue {
    let mut map: BTreeMap<FieldPath, Vec<PathEvent>> = BTreeMap::new();
    for mut fact in facts {
        fact.path.truncate();
        map.entry(fact.path).or_insert(fact.chain);
    }
    if let Some(chain) = map.get(&FieldPath::whole()).cloned() {
        return vec![TaintFact::whole(chain)];
    }
    map.into_iter()
        .map(|(path, chain)| TaintFact { path, chain })
        .collect()
}

/// 合并污染值（用于二元/模板/对象展开等需要单链的场景）：空值 → 空。
pub(crate) fn merge_fact_chains(facts: &[TaintFact]) -> Option<Vec<PathEvent>> {
    let mut any = false;
    let mut merged = Vec::new();
    for fact in facts {
        any = true;
        merged.extend(fact.chain.clone());
    }
    any.then_some(merged)
}

/// 把任意污染值压成整值污染（回调参数/for-of/动态索引保守继承）。
pub(crate) fn collapse_to_whole(facts: &[TaintFact]) -> TaintValue {
    let Some(chain) = facts.first().map(|f| f.chain.clone()) else {
        return Vec::new();
    };
    vec![TaintFact::whole(chain)]
}

#[derive(Default, Clone, Debug)]
pub(crate) struct BlockState {
    /// symbol index → (field path → 证据链)
    taints: BTreeMap<u32, BTreeMap<FieldPath, Vec<PathEvent>>>,
}

impl BlockState {
    fn covers(&self, sym: u32, path: &FieldPath) -> bool {
        let Some(map) = self.taints.get(&sym) else {
            return false;
        };
        map.contains_key(&FieldPath::whole()) || map.contains_key(path)
    }

    fn insert_raw(&mut self, sym: u32, path: FieldPath, chain: Vec<PathEvent>) {
        let mut path = path;
        path.truncate();
        let map = self.taints.entry(sym).or_default();
        if path.is_whole() {
            map.entry(path).or_insert(chain);
            return;
        }
        if map.contains_key(&FieldPath::whole()) {
            return;
        }
        map.entry(path).or_insert(chain);
    }

    pub(crate) fn taint_at(&mut self, sym: SymbolId, path: FieldPath, chain: Vec<PathEvent>) {
        self.insert_raw(sym.index() as u32, path, chain);
    }

    /// 保守近似边界：空 facts 不清除旧污染（覆盖赋值 `x = 'safe'` 后 x 仍保持旧污染；
    /// 单调只增保证 worklist 收敛，宁漏报/保守误报边界记录在 taint-models 文档）。
    pub(crate) fn taint_facts(&mut self, sym: SymbolId, facts: &[TaintFact]) {
        for fact in facts {
            self.taint_at(sym, fact.path.clone(), fact.chain.clone());
        }
    }

    pub(crate) fn facts_of(&self, sym: SymbolId) -> TaintValue {
        let Some(map) = self.taints.get(&(sym.index() as u32)) else {
            return Vec::new();
        };
        if let Some(chain) = map.get(&FieldPath::whole()).cloned() {
            return vec![TaintFact::whole(chain)];
        }
        map.iter()
            .map(|(path, chain)| TaintFact {
                path: path.clone(),
                chain: chain.clone(),
            })
            .collect()
    }

    pub(crate) fn clear_symbol(&mut self, sym: SymbolId) {
        self.taints.remove(&(sym.index() as u32));
    }

    /// 语义子集：self 的每个 (sym,path) 被 other 覆盖（同路径或 other 有整值污染）。
    pub(crate) fn is_subset_of(&self, other: &BlockState) -> bool {
        self.taints.iter().all(|(&sym, map)| {
            let Some(other_map) = other.taints.get(&sym) else {
                return false;
            };
            let other_whole = other_map.contains_key(&FieldPath::whole());
            map.keys()
                .all(|path| other_whole || other_map.contains_key(path))
        })
    }

    /// 将 other 中尚未覆盖的污染合并进 self；返回是否新增了污染路径（worklist 传播门控）。
    pub(crate) fn merge_from(&mut self, other: &BlockState) -> bool {
        let mut changed = false;
        for (&sym, map) in &other.taints {
            for (path, chain) in map {
                if !self.covers(sym, path) {
                    self.insert_raw(sym, path.clone(), chain.clone());
                    changed = true;
                }
            }
        }
        changed
    }

    /// 合并 inner 中除局部符号外的污染（局部函数副作用回写，不泄漏函数参数/局部变量）。
    pub(crate) fn merge_excluding(&mut self, inner: &BlockState, excluded_symbols: &BTreeSet<u32>) {
        for (&sym, map) in &inner.taints {
            if excluded_symbols.contains(&sym) {
                continue;
            }
            for (path, chain) in map {
                if !self.covers(sym, path) {
                    self.insert_raw(sym, path.clone(), chain.clone());
                }
            }
        }
    }
}
