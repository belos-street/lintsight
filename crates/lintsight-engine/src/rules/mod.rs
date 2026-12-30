//! 规则层（T2.2 产品化）：`EngineRule` trait = Rust 轨道规则的唯一接入面。
//!
//! registry() 是全部引擎规则的登记处（Summary.rules 由此生成，M2-DR5 的
//! source/sanitizer/sink 表交叠校验挂在登记期）。规则 id 一律 `lintsight-engine/<name>`。
//! RawDiag 必须 arena 无关（全 owned/'static）——FileContext drop 后诊断仍存活。
//!
//! 目录约定：
//! - `rules/mod.rs`：trait / RawDiag / registry（策略层，不含具体分析算法）
//! - `rules/no_eval.rs`、`rules/taint/*.rs`、`rules/arch_boundaries.rs`、`rules/deep_import.rs`：单规则一文件
//! - `rules/tests.rs`：规则契约与行为回归（从原 rules.rs 迁出）

mod arch_boundaries;
mod deep_import;
mod no_eval;
mod taint;
#[cfg(test)]
mod tests;

pub(crate) use taint::interproc_rules;

use std::collections::BTreeMap;

use oxc_span::Span;

use crate::context::FileContext;
use crate::protocol::{ArchConfig, PathEvent, TsPathMapping};

use arch_boundaries::ArchBoundaries;
use deep_import::NoDeepImport;
use no_eval::NoEval;
use taint::{
    NoCodeInjection, NoCommandInjection, NoHtmlInjection, NoOpenRedirect, NoPathTraversal,
    NoPrototypePollutionMerge, NoSsrf,
};

pub struct RawDiag {
    pub rule_id: &'static str,
    pub severity: &'static str,
    pub message: String,
    pub span: Span,
    /// taint 规则证据链；普通规则为空
    pub path_events: Vec<PathEvent>,
}

/// Send+Sync：T2.6 rayon 文件级并行要求规则可跨线程共享（规则须无内部可变状态）
pub trait EngineRule: Send + Sync {
    fn id(&self) -> &'static str;
    fn check<'a>(&self, ctx: &FileContext<'a>) -> Vec<RawDiag>;
}

/// 全部引擎规则登记处（表交叠校验随登记执行——校验失败即引擎启动 panic，
/// Bun 侧 fail-open 降级，cargo test 提前拦截）。
/// arch 配置缺省时架构规则不注册（Summary.rules 亦不含）；ts_paths 同随 stdin 下发。
/// `packages` = exports 包表（main 按配置发现，None/空 → no-deep-import 不注册）。
pub fn registry(
    arch: Option<&ArchConfig>,
    ts_paths: &[TsPathMapping],
    packages: Option<&BTreeMap<String, crate::analysis::pkgexports::PackageInfo>>,
) -> Vec<Box<dyn EngineRule>> {
    taint::validate_tables();
    let mut rules: Vec<Box<dyn EngineRule>> = vec![
        Box::new(NoEval),
        Box::new(NoPathTraversal),
        Box::new(NoCommandInjection),
        Box::new(NoSsrf),
        Box::new(NoPrototypePollutionMerge),
        Box::new(NoOpenRedirect),
        Box::new(NoHtmlInjection),
        Box::new(NoCodeInjection),
    ];
    if let Some(cfg) = arch {
        rules.push(Box::new(ArchBoundaries {
            config: cfg.clone(),
            ts_paths: ts_paths.to_vec(),
        }));
    }
    if let Some(pkgs) = packages {
        if !pkgs.is_empty() {
            rules.push(Box::new(NoDeepImport {
                packages: pkgs.clone(),
            }));
        }
    }
    rules
}
