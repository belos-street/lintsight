//! O1c 跨文件/跨过程 taint 编排（design-m4 v0.1）：
//! 1. Stage 1 已在 `analyze_file` 内收集每文件 imports/reexports/本地 import 调用；
//! 2. 解析 import/reexport 图，得到需要摘要的导出函数键；
//! 3. 按规则做摘要不动点（最多 MAX_ROUNDS 轮，确定性排序）；
//! 4. 对引用摘要的文件跑带 InterprocEnv 的 taint 分析，过滤出跨文件诊断并按原文件/span 回填。
//!
//! v0 边界（写入 design-m4）：仅静态 import/require 本地模块 + 顶层导出函数；
//! 动态 import、对象方法、高阶函数、跨文件回调、嵌套 re-export 环保守跳过（漏报不误报）。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use oxc_allocator::Allocator;

use crate::context::with_context_config;
use crate::protocol::{Diagnostic, Span, TsPathMapping};
use crate::taint::{parse_param_marker, FileInterprocInfo, InterprocEnv};

const MAX_ROUNDS: usize = 6;

fn read_source(cache: &mut BTreeMap<String, String>, root: &Path, rel: &str) -> Option<String> {
    if let Some(src) = cache.get(rel) {
        return Some(src.clone());
    }
    let abs = if Path::new(rel).is_absolute() {
        Path::new(rel).to_path_buf()
    } else {
        root.join(rel)
    };
    let src = std::fs::read_to_string(&abs).ok()?;
    cache.insert(rel.to_string(), src.clone());
    Some(src)
}

fn resolve_export_key(
    module: &str,
    export: &str,
    infos: &BTreeMap<String, &FileInterprocInfo>,
    visiting: &BTreeSet<(String, String)>,
) -> Option<(String, String)> {
    let key = (module.to_string(), export.to_string());
    if visiting.contains(&key) {
        return None;
    }
    let info = infos.get(module)?;
    let mut next_visiting = visiting.clone();
    next_visiting.insert(key.clone());

    // 1) 本地直接导出（遮蔽同名 re-export）
    if info.exports.contains(export) {
        return Some(key);
    }
    // 2) 精确 named re-export：export { x as y } from './t'（每分支独立回溯）
    for re in &info.reexports {
        if re.exported == export {
            if let Some(imported) = &re.imported {
                if let Some(resolved) =
                    resolve_export_key(&re.target, imported, infos, &next_visiting)
                {
                    return Some(resolved);
                }
            }
        }
    }
    // 3) export * from './t'：逐个分支校验目标是否真的导出该符号
    for re in &info.reexports {
        if re.exported == "*" && re.imported.is_none() {
            if let Some(resolved) = resolve_export_key(&re.target, export, infos, &next_visiting) {
                return Some(resolved);
            }
        }
    }
    None
}

/// 跨文件分析入口：返回需追加到引擎输出流的诊断（已排序；main 负责与过程内诊断去重合并）
pub(crate) fn analyze_cross_file(
    root: &Path,
    files: &[(String, FileInterprocInfo)],
    ts_paths: &[TsPathMapping],
) -> Vec<Diagnostic> {
    if files.is_empty() {
        return Vec::new();
    }
    let mut infos_by_module: BTreeMap<String, &FileInterprocInfo> = BTreeMap::new();
    let mut file_by_module: BTreeMap<String, String> = BTreeMap::new();
    for (rel, info) in files {
        if info.module_key.is_empty() {
            continue;
        }
        infos_by_module
            .entry(info.module_key.clone())
            .or_insert(info);
        file_by_module
            .entry(info.module_key.clone())
            .or_insert_with(|| rel.clone());
    }

    // 所有被本地 import 引用的 (module_key, export) → resolve alias/reexport
    let mut raw_keys: BTreeSet<(String, String)> = BTreeSet::new();
    for (_, info) in files {
        for key in &info.imported_calls {
            if infos_by_module.contains_key(&key.0) {
                raw_keys.insert(key.clone());
            }
        }
    }
    if raw_keys.is_empty() {
        return Vec::new();
    }
    let mut aliases: BTreeMap<(String, String), (String, String)> = BTreeMap::new();
    let mut resolved_keys: BTreeSet<(String, String)> = BTreeSet::new();
    for key in &raw_keys {
        let visiting = BTreeSet::new();
        if let Some(resolved) = resolve_export_key(&key.0, &key.1, &infos_by_module, &visiting) {
            if resolved != *key {
                aliases.insert(key.clone(), resolved.clone());
            }
            resolved_keys.insert(resolved);
        }
    }
    if resolved_keys.is_empty() {
        return Vec::new();
    }

    // 按模块分组的导出名列表（稳定序）
    let mut keys_by_module: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (module, export) in &resolved_keys {
        keys_by_module
            .entry(module.clone())
            .or_default()
            .push(export.clone());
    }
    for exports in keys_by_module.values_mut() {
        exports.sort();
        exports.dedup();
    }

    let specs = crate::rules::interproc_rules();
    let mut source_cache: BTreeMap<String, String> = BTreeMap::new();
    let mut all_diags: Vec<Diagnostic> = Vec::new();
    let mut seen_keys: BTreeSet<(String, String, u32)> = BTreeSet::new();

    for spec in &specs {
        // —— 摘要不动点 ——
        let mut env = InterprocEnv {
            summaries: BTreeMap::new(),
            aliases: aliases.clone(),
        };
        for _round in 0..MAX_ROUNDS {
            let mut next = BTreeMap::new();
            for (module_key, export_names) in &keys_by_module {
                let Some(rel) = file_by_module.get(module_key) else {
                    continue;
                };
                let Some(source) = read_source(&mut source_cache, root, rel) else {
                    continue;
                };
                let allocator = Allocator::default();
                let computed = with_context_config(&allocator, rel, &source, ts_paths, |ctx| {
                    crate::taint::summarize_exports_in_context(ctx, spec.tables, &env, export_names)
                });
                for (name, summary) in computed {
                    next.insert((module_key.clone(), name), summary);
                }
            }
            if next == env.summaries {
                break;
            }
            env.summaries = next;
        }
        if env.summaries.is_empty() {
            continue;
        }

        // —— 候选 caller 文件：引用任一可解析摘要 ——
        let mut candidates: BTreeSet<String> = BTreeSet::new();
        for (rel, info) in files {
            for key in &info.imported_calls {
                let actual = env.aliases.get(key).unwrap_or(key);
                if env.summaries.contains_key(actual) {
                    candidates.insert(rel.clone());
                    break;
                }
            }
        }

        for rel in candidates {
            let Some(source) = read_source(&mut source_cache, root, &rel) else {
                continue;
            };
            let allocator = Allocator::default();
            let mut hits_out: Vec<Diagnostic> = Vec::new();
            with_context_config(&allocator, &rel, &source, ts_paths, |ctx| {
                let hits = crate::taint::run_interproc_hits(ctx, spec.tables, &env);
                for hit in hits {
                    let hit_file_foreign = hit.file.as_deref().is_some_and(|f| f != rel.as_str());
                    let foreign_event = hit
                        .events
                        .iter()
                        .any(|ev| ev.file.as_deref().is_some_and(|f| f != rel.as_str()));
                    if !hit_file_foreign && !foreign_event {
                        continue; // 纯过程内命中：已由规则 check() 报告
                    }
                    let sink_file = hit.file.clone().unwrap_or_else(|| rel.clone());
                    let (line, column) = match (hit.line, hit.column) {
                        (Some(l), Some(c)) => (l, c),
                        _ => ctx.line_col(hit.span.start),
                    };
                    let mut events = Vec::new();
                    let mut bad = false;
                    for ev in &hit.events {
                        if parse_param_marker(ev).is_some() {
                            bad = true;
                            break;
                        }
                        let mut out_ev = ev.clone();
                        let owner = ev.file.clone().unwrap_or_else(|| rel.clone());
                        if ev.file.is_none() {
                            let (l, c) = ctx.line_col(ev.offset);
                            out_ev.line = l;
                            out_ev.column = c;
                        }
                        out_ev.file = if owner == sink_file {
                            None
                        } else {
                            Some(owner)
                        };
                        events.push(out_ev);
                    }
                    if bad || events.is_empty() {
                        continue;
                    }
                    let key = (spec.rule_id.to_string(), sink_file.clone(), hit.span.start);
                    if seen_keys.contains(&key) {
                        continue;
                    }
                    seen_keys.insert(key);
                    hits_out.push(Diagnostic {
                        kind: "diagnostic",
                        rule_id: spec.rule_id.to_string(),
                        severity: spec.severity,
                        message: (spec.message)(&hit),
                        file: sink_file,
                        span: Span {
                            offset: hit.span.start,
                            length: hit.span.end.saturating_sub(hit.span.start),
                            line,
                            column,
                        },
                        path_events: events,
                    });
                }
            });
            all_diags.extend(hits_out);
        }
    }

    all_diags.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then(a.span.offset.cmp(&b.span.offset))
            .then(a.rule_id.cmp(&b.rule_id))
    });
    all_diags
}
