//! no-deep-import（FR-304③）：package exports 面约束，opt-in（arch.enforceExports）。
//! 包表由 main 发现并克隆（Send+Sync 要求 owned 数据）。

use std::collections::BTreeMap;

use super::{EngineRule, RawDiag};
use crate::context::FileContext;

pub(crate) struct NoDeepImport {
    pub(crate) packages: BTreeMap<String, crate::analysis::pkgexports::PackageInfo>,
}

impl EngineRule for NoDeepImport {
    fn id(&self) -> &'static str {
        crate::analysis::pkgexports::rule_id()
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::analysis::pkgexports::run(ctx, &self.packages)
    }
}
