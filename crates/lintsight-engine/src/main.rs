//! lintsight-engine —— M2 深度分析引擎（Rust sidecar，design-m2 §4.1）。
//!
//! 协议（M2-DR1，JSON Lines）：
//!   输入：`lintsight-engine --root <dir>` + stdin JSON `{"files": ["<相对/绝对路径>", …]}`
//!   输出：stdout 逐行 JSON——
//!     {"type":"diagnostic","ruleId":"lintsight-engine/<name>","severity":"error|warning",
//!      "message":"…","file":"…","span":{"offset":n,"length":n,"line":n,"column":n}}
//!     {"type":"summary","files":n,"rules":["lintsight-engine/<name>",…]}
//!
//! 失败语义：任何输入异常 → stderr 输出错误 + exit 2，Bun 侧 fail-open 降级纯 M1 扫描。
//! T2.2 范围：FileContext 消费层（semantic+CFG 查询面）+ 规则 trait + 流式分配
//! （每文件独立 arena，分析完即 drop——峰值 ≈ 最大单文件，与批大小无关）。
//! FR-304②③：importCycles（图后处理 pass）与 enforceExports（包表发现 +
//! no-deep-import 规则）均为 opt-in，关闭时零额外开销。

mod analysis;
mod analyze;
mod context;
mod interproc;
mod protocol;
mod rules;
mod taint;

use std::collections::BTreeMap;
use std::io::{self, Read};

use oxc_allocator::Allocator;
use rayon::prelude::*;

use crate::analysis::{arch, graph, pkgexports};

/// `--concurrency <n>` / `--concurrency=<n>` 解析（缺省 None = rayon 默认全核）。
fn parse_concurrency(args: &[String]) -> Result<Option<usize>, String> {
    let mut found: Option<&str> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--concurrency" {
            let Some(v) = args.get(i + 1) else {
                return Err("--concurrency requires a positive integer".into());
            };
            found = Some(v.as_str());
            i += 2;
            continue;
        }
        if let Some(v) = args[i].strip_prefix("--concurrency=") {
            found = Some(v);
        }
        i += 1;
    }
    let Some(raw) = found else {
        return Ok(None);
    };
    let n: usize = raw
        .parse()
        .map_err(|_| format!("--concurrency expects a positive integer, got '{raw}'"))?;
    if n == 0 {
        return Err("--concurrency must be >= 1".into());
    }
    Ok(Some(n))
}

/// `--root <dir>` 解析（缺省 cwd）；显式给值但缺目录参数时报错（exit 2）。
fn parse_root_arg(args: &[String]) -> Result<Option<std::path::PathBuf>, String> {
    let Some(i) = args.iter().position(|a| a == "--root") else {
        return Ok(None);
    };
    let Some(v) = args.get(i + 1) else {
        return Err("--root requires a directory".into());
    };
    Ok(Some(std::path::PathBuf::from(v)))
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("lintsight-engine {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let concurrency = parse_concurrency(&args).unwrap_or_else(|e| protocol::fatal(&e));
    let root = parse_root_arg(&args)
        .unwrap_or_else(|e| protocol::fatal(&e))
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|e| protocol::fatal(&format!("cwd unavailable: {e}")))
        });
    if !root.is_dir() {
        protocol::fatal(&format!(
            "--root is not an existing directory: {}",
            root.display()
        ));
    }

    let mut stdin = String::new();
    io::stdin()
        .read_to_string(&mut stdin)
        .unwrap_or_else(|e| protocol::fatal(&format!("stdin read failed: {e}")));
    let input: protocol::EngineInput = serde_json::from_str(&stdin)
        .unwrap_or_else(|e| protocol::fatal(&format!("stdin JSON parse failed: {e}")));

    let ts_paths = input.ts_paths.unwrap_or_default();
    let want_cycles = input.arch.as_ref().is_some_and(|a| a.import_cycles);
    let want_exports = input.arch.as_ref().is_some_and(|a| a.enforce_exports);

    // FR-304③：exports 包表发现（opt-in；失败按空表处理 = 规则不注册，fail-open）
    let packages: BTreeMap<String, pkgexports::PackageInfo> = if want_exports {
        pkgexports::discover(&root)
    } else {
        BTreeMap::new()
    };

    let rules = rules::registry(
        input.arch.as_ref(),
        &ts_paths,
        if want_exports { Some(&packages) } else { None },
    );

    // 文件级并行（T2.6）：rayon par_iter，collect 保序 → 诊断顺序与串行一致
    //（M1-DR4 确定性）；每文件独立 arena，峰值 ≈ 线程数 × 最大单文件。
    // `--concurrency <n>` 可限制线程池大小（缺省 rayon 默认全核）。
    let run_analysis = || -> Vec<Option<(analyze::FileOutput, String)>> {
        input
            .files
            .par_iter()
            .map(|file| {
                let file_path = std::path::Path::new(file);
                let abs = if file_path.is_absolute() {
                    file_path.to_path_buf()
                } else {
                    root.join(file)
                };
                let Ok(source) = std::fs::read_to_string(&abs) else {
                    return None; // 读不到的文件跳过（Bun 侧已做过存在性筛选）
                };
                let rel = abs
                    .strip_prefix(&root)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| file.replace('\\', "/"));
                let allocator = Allocator::default();
                let out = analyze::analyze_file(
                    &allocator,
                    &rel,
                    &source,
                    &rules,
                    &ts_paths,
                    want_cycles, // 边原料仅循环检测开启时收集（零开销原则）
                );
                Some((out, rel))
            })
            .collect()
    };
    let file_results = match concurrency {
        Some(n) => rayon::ThreadPoolBuilder::new()
            .num_threads(n)
            .build()
            .unwrap_or_else(|e| protocol::fatal(&format!("rayon thread pool: {e}")))
            .install(run_analysis),
        None => run_analysis(),
    };

    let mut diagnostics = Vec::new();
    let mut scanned = 0usize;
    let mut interproc_infos: Vec<(String, crate::taint::FileInterprocInfo)> = Vec::new();
    // FR-304②：词法 import 边表（扩展名剥离归一；解析口径与 arch-boundaries 一致）。
    // node2real：剥离键 → 真实 rel 路径（诊断 file 必须用真实路径，合并层按
    // scanRel 映射回报告文件）
    let mut edges: graph::EdgeTable = BTreeMap::new();
    let mut node2real: BTreeMap<String, String> = BTreeMap::new();
    for (out, rel) in file_results.into_iter().flatten() {
        diagnostics.extend(out.diagnostics);
        interproc_infos.push((rel.clone(), out.interproc));
        if want_cycles {
            let node = graph::strip_extension(&rel);
            node2real.entry(node.clone()).or_insert(rel.clone());
            let targets: &mut Vec<(String, oxc_span::Span)> = edges.entry(node).or_default();
            for (specifier, span, type_only) in out.specifiers {
                // type-only import TS 擦除后无运行时环 → 图边不收
                if type_only {
                    continue;
                }
                if let Some(target) = arch::resolve_target(&rel, &specifier, &ts_paths) {
                    targets.push((graph::strip_extension(&target), span));
                }
            }
        }
        scanned += 1;
    }

    // O1c：跨文件/跨过程 taint（摘要不动点 + 跨文件证据链补全；过程内结果保持不变）
    let cross_diags = interproc::analyze_cross_file(&root, &interproc_infos, &ts_paths);
    if !cross_diags.is_empty() {
        let existing: std::collections::BTreeSet<(String, String, u32)> = diagnostics
            .iter()
            .map(|d| (d.rule_id.clone(), d.file.clone(), d.span.offset))
            .collect();
        for d in cross_diags {
            if !existing.contains(&(d.rule_id.clone(), d.file.clone(), d.span.offset)) {
                diagnostics.push(d);
            }
        }
    }

    if want_cycles {
        for mut cycle in graph::detect_cycles(&edges) {
            // 环链展示与 file 定位都用真实路径（扩展名回归）
            for n in &mut cycle.cycle {
                if let Some(real) = node2real.get(n) {
                    *n = real.clone();
                }
            }
            cycle.file = node2real.get(&cycle.file).cloned().unwrap_or(cycle.file);
            let (line, column) = line_col_of(&root, &cycle);
            diagnostics.push(protocol::Diagnostic {
                kind: "diagnostic",
                rule_id: "lintsight-engine/no-import-cycle".into(),
                severity: "error",
                message: format!(
                    "Import cycle detected: {}. Breaking the cycle (e.g. via an intermediate module or dependency inversion) keeps module boundaries clean. (no-import-cycle)",
                    cycle.cycle.join(" → ")
                ),
                file: cycle.file,
                span: protocol::Span {
                    offset: cycle.span.start,
                    length: cycle.span.end - cycle.span.start,
                    line,
                    column,
                },
                path_events: Vec::new(),
            });
        }
    }

    for d in &diagnostics {
        protocol::emit_line(d);
    }
    let summary = protocol::Summary {
        kind: "summary",
        version: env!("CARGO_PKG_VERSION").into(),
        files: scanned,
        rules: rules.iter().map(|r| r.id().to_string()).collect(),
    };
    protocol::emit_line(&summary);
}

/// 图诊断的行号换算：edges 内 span 是 oxc Span（offset 起算）——需要该文件源码。
/// 独立 helper：重新读源码 + 行号表（每 cycle 文件至多一次，环文件是少数）。
fn line_col_of(root: &std::path::Path, cycle: &graph::CycleDiag) -> (u32, u32) {
    let abs = root.join(&cycle.file);
    if let Ok(source) = std::fs::read_to_string(&abs) {
        let lm = context::LineMap::new(&source);
        return lm.to_line_col(cycle.span.start);
    }
    (1, 1) // 读不到源码（扫描后被删等）→ 退化 1:1，不阻塞输出
}

#[cfg(test)]
mod tests {
    use super::parse_concurrency;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn concurrency_default_and_forms() {
        assert_eq!(parse_concurrency(&args(&[])), Ok(None));
        assert_eq!(
            parse_concurrency(&args(&["--concurrency", "4"])),
            Ok(Some(4))
        );
        assert_eq!(parse_concurrency(&args(&["--concurrency=2"])), Ok(Some(2)));
    }

    #[test]
    fn concurrency_rejects_invalid_values() {
        assert!(parse_concurrency(&args(&["--concurrency"])).is_err());
        assert!(parse_concurrency(&args(&["--concurrency", "0"])).is_err());
        assert!(parse_concurrency(&args(&["--concurrency", "abc"])).is_err());
        assert!(parse_concurrency(&args(&["--concurrency=-1"])).is_err());
    }

    #[test]
    fn root_arg_parsing_and_missing_value() {
        use super::parse_root_arg;
        assert_eq!(parse_root_arg(&args(&[])), Ok(None));
        assert_eq!(
            parse_root_arg(&args(&["--root", "/tmp"])),
            Ok(Some(std::path::PathBuf::from("/tmp")))
        );
        assert!(parse_root_arg(&args(&["--root"])).is_err());
    }
}
