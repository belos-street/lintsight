//! 污点状态：块入口污染集（单调只增 → 不动点收敛）。

use std::collections::{BTreeMap, BTreeSet};

use oxc_syntax::symbol::SymbolId;

use crate::protocol::PathEvent;

/// 块入口污染状态（单调只增 → 收敛保证）。prov 记录每个污染符号的证据链，
/// 合并取先到（worklist 顺序确定 → 结果确定，M1-DR4 精神）。
#[derive(Default, Clone)]
pub(crate) struct BlockState {
    pub(crate) syms: BTreeSet<SymbolId>,
    pub(crate) prov: BTreeMap<u32, Vec<PathEvent>>,
}

impl BlockState {
    pub(crate) fn taint(&mut self, sym: SymbolId, chain: Vec<PathEvent>) {
        self.prov.entry(sym.index() as u32).or_insert(chain);
        self.syms.insert(sym);
    }

    pub(crate) fn chain_of(&self, sym: SymbolId) -> Option<&Vec<PathEvent>> {
        self.prov.get(&(sym.index() as u32))
    }
}
