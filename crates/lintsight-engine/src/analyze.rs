//! 单文件分析驱动（T2.2）：FileContext 构建 → 规则遍历 → 协议诊断整形。
//!
//! 内存纪律的实现点：allocator/source 均由调用方按文件创建，本函数返回即随
//! 作用域释放；诊断整形在此完成（line/col 由 FileContext 的行号表换算），
//! 产出的 `Diagnostic` 全 owned，arena 释放后仍可安全输出。
//!
//! `collect_imports` = 循环依赖图 pass（FR-304②）的边原料：开启时顺带抽取
//! import 说明符（span 为 oxc Span 纯数据，arena 无关）——只在配置开关打开时
//! 收集，关闭时零额外开销（taint-only 扫描路径不变）。

use oxc_allocator::Allocator;
use oxc_span::Span as RawSpan;

use crate::context::{with_context_config, FileContext};
use crate::protocol::{Diagnostic, Span, TsPathMapping};
use crate::rules::{EngineRule, RawDiag};
use crate::taint::FileInterprocInfo;

pub struct FileOutput {
    pub diagnostics: Vec<Diagnostic>,
    /// (specifier, source 字面量 span, is_type_only)——仅 collect_imports=true 时非空
    pub specifiers: Vec<(String, RawSpan, bool)>,
    /// O1c：跨文件分析 Stage 1 文件元数据（imports/reexports/本地 import 调用）
    pub interproc: FileInterprocInfo,
}

pub fn analyze_file(
    allocator: &Allocator,
    rel_path: &str,
    source: &str,
    rules: &[Box<dyn EngineRule>],
    ts_paths: &[TsPathMapping],
    collect_imports: bool,
) -> FileOutput {
    with_context_config(
        allocator,
        rel_path,
        source,
        ts_paths,
        |ctx: &FileContext| {
            let mut diagnostics = Vec::new();
            for rule in rules {
                for raw in rule.check(ctx) {
                    diagnostics.push(shape_diag(rel_path, ctx, raw));
                }
            }
            let specifiers = if collect_imports {
                crate::analysis::arch::collect_specifiers(ctx)
            } else {
                Vec::new()
            };
            // 快路径：无 import/require/export 文本时无需收集跨文件元数据
            // （export 声明名也需收集以支持 export * 分支解析/直出存在性校验）
            let needs_interproc = source.contains("import")
                || source.contains("require")
                || source.contains("export");
            let interproc = if needs_interproc {
                crate::taint::collect_file_info(ctx)
            } else {
                FileInterprocInfo {
                    module_key: crate::analysis::graph::strip_extension(rel_path),
                    ..Default::default()
                }
            };
            FileOutput {
                diagnostics,
                specifiers,
                interproc,
            }
        },
    )
}

fn shape_diag(rel_path: &str, ctx: &FileContext, mut raw: RawDiag) -> Diagnostic {
    let (line, column) = ctx.line_col(raw.span.start);
    // 证据链事件的 line/column 统一在整形点换算（M3 T3.1：SARIF relatedLocations 消费面）
    // O1c：跨文件事件（file Some）已带目标文件行号，只整形同文件事件（file None）
    for ev in &mut raw.path_events {
        if ev.file.is_some() {
            continue;
        }
        let (l, c) = ctx.line_col(ev.offset);
        ev.line = l;
        ev.column = c;
    }
    Diagnostic {
        kind: "diagnostic",
        rule_id: raw.rule_id.into(),
        severity: raw.severity,
        message: raw.message,
        file: rel_path.into(),
        span: Span {
            offset: raw.span.start,
            length: raw.span.end - raw.span.start,
            line,
            column,
        },
        path_events: raw.path_events,
    }
}
