//! arch-boundaries（T2.4）：zone 依赖方向，配置驱动（stdin 下发，缺省不注册）。
//! 拥有配置/映射克隆（'static）——不借用 stdin 输入的生命周期。

use super::{EngineRule, RawDiag};
use crate::context::FileContext;
use crate::protocol::{ArchConfig, TsPathMapping};

pub(crate) struct ArchBoundaries {
    pub(crate) config: ArchConfig,
    pub(crate) ts_paths: Vec<TsPathMapping>,
}

impl EngineRule for ArchBoundaries {
    fn id(&self) -> &'static str {
        crate::analysis::arch::rule_id()
    }

    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag> {
        crate::analysis::arch::run(ctx, &self.config, &self.ts_paths)
    }
}
