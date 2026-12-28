use super::taint::{
    COMMAND_INJECTION_TABLES, PATH_TRAVERSAL_TABLES, PROTO_POLLUTION_TABLES, SSRF_TABLES,
};
use super::*;

fn hits(source: &str) -> Vec<Span> {
    let allocator = oxc_allocator::Allocator::default();
    let mut spans = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        spans = NoEval.check(ctx).into_iter().map(|d| d.span).collect();
    });
    spans
}

#[test]
fn detects_direct_eval_call() {
    let spans = hits("eval('1+1')\n");
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].start, 0);
    assert_eq!(spans[0].end, 11); // 整个 CallExpression：eval('1+1') = 11 chars
}

#[test]
fn ignores_member_call_and_clean_code() {
    assert!(hits("foo.eval('1')\n").is_empty());
    assert!(hits("const e = 1\nconsole.log(e)\n").is_empty());
}

// —— no-open-redirect（M3 召回扩充，juice-shop redirect 埋洞三形态） ——

fn redirect_hits(source: &str) -> Vec<(u32, Vec<String>)> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoOpenRedirect.check(ctx) {
            out.push((
                d.span.start,
                d.path_events.iter().map(|e| e.node.clone()).collect(),
            ));
        }
    });
    out
}

#[test]
fn detects_destructured_query_to_redirect() {
    // juice-shop routes/redirect.ts 实况形态：({ query }: Request) 解构 + query.to as string
    let hits = redirect_hits(
            "export function f() {\n  return ({ query }, res) => {\n    const toUrl = query.to as string\n    res.redirect(toUrl)\n  }\n}\n",
        );
    assert_eq!(hits.len(), 1, "解构请求源 + TS as 剥离后应命中");
    let chain = &hits[0].1;
    assert_eq!(chain.first().map(String::as_str), Some("query.to"));
    assert_eq!(chain.last().map(String::as_str), Some("res.redirect"));
}

#[test]
fn detects_member_source_redirect() {
    // req.query.to 直达形态（member_sources 命中，无需回退）
    let hits = redirect_hits("res.redirect(req.query.to)\n");
    assert_eq!(hits.len(), 1);
}

#[test]
fn redirect_ignores_literal_and_sanitized() {
    // 字面量目标（静态配置跳转）不报
    assert!(redirect_hits("res.redirect('/profile')\n").is_empty());
    // 未污染变量不报
    assert!(redirect_hits("res.redirect(url)\n").is_empty());
}

#[test]
fn redirect_ignores_anchored_concat() {
    // M3 误报分析反哺（express mvc 实况）：字面量前缀锚定拼接无法逃逸为站外
    // URL（`//evil.com` 拼进 `/user/` 前缀后仍是相对路径）→ 非开放重定向
    assert!(
        redirect_hits("res.redirect('/user/' + id)\n").is_empty(),
        "字面量前缀锚定 concat 清洁"
    );
    assert!(
        redirect_hits("res.redirect(`/user/${id}`)\n").is_empty(),
        "模板串首段锚定清洁"
    );
    // 对照：整段可变量仍报（锚定语义只豁免拼接形态）
    assert_eq!(redirect_hits("res.redirect(req.query.url)\n").len(), 1);
}

#[test]
fn redirect_reports_escapable_prefix_concat() {
    // M3 review 发现 ①②：锚定前缀可逃逸形态不得豁免——
    // `/`+`/evil.com` = 协议相对 URL；`''`/`' '` 前缀等于未锚定（URL 解析剥前导空白）。
    for prefix in ["/", "//", "", " "] {
        let src = format!("res.redirect('{prefix}' + req.query.to)\n");
        assert_eq!(
            redirect_hits(&src).len(),
            1,
            "concat 前缀 {prefix:?} 可逃逸，锚定豁免不适用"
        );
    }
    // 模板串首静态段同判据（两分支防护对齐）
    for prefix in ["/", "//", "", " "] {
        let src = format!("res.redirect(`{prefix}${{req.query.to}}`)\n");
        assert_eq!(
            redirect_hits(&src).len(),
            1,
            "模板串前缀 {prefix:?} 可逃逸，锚定豁免不适用"
        );
    }
}

// —— no-path-traversal（taint 竖切验收用例，对应 text-rpg readdir→join→readFile 场景） ——

fn traversal_hits(source: &str) -> Vec<(u32, Vec<&'static str>)> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoPathTraversal.check(ctx) {
            out.push((d.span.start, d.path_events.iter().map(|e| e.kind).collect()));
        }
    });
    out
}

const READDIR_JOIN_READ: &str = "\
import fs from 'node:fs'
import path from 'node:path'
const files = fs.readdirSync('./data')
for (const f of files) {
  fs.readFileSync(path.join('./data', f))
}
";

#[test]
fn detects_readdir_join_sink_loop() {
    let hits = traversal_hits(READDIR_JOIN_READ);
    assert_eq!(hits.len(), 1, "回边不动点收敛后 sink 只报一次");
    // 证据链完整：source → propagation(join) → sink
    assert_eq!(hits[0].1, vec!["source", "propagation", "sink"]);
}

#[test]
fn path_events_carry_line_col() {
    // M3 T3.1：SARIF relatedLocations 依赖事件级 line/column（1-based）。
    // READDIR_JOIN_READ：source=readdirSync(L3) → join(L5) → sink=readFileSync(L5)。
    // 走 analyze_file（shape_diag 是换算点），非 check() 的 RawDiag。
    let allocator = oxc_allocator::Allocator::default();
    let rules = registry(None, &[], None);
    let out = crate::analyze::analyze_file(
        &allocator,
        "a.ts",
        READDIR_JOIN_READ,
        rules.as_slice(),
        false,
    );
    let chain: Vec<(u32, u32)> = out.diagnostics[0]
        .path_events
        .iter()
        .map(|e| (e.line, e.column))
        .collect();
    assert_eq!(out.diagnostics.len(), 1);
    let lines: Vec<u32> = chain.iter().map(|(l, _)| *l).collect();
    assert_eq!(lines, vec![3, 5, 5], "事件行号 1-based 且与源码对应");
    for (line, col) in &chain {
        assert!(*line > 0 && *col > 0, "line/column 均已换算（非 0 占位）");
    }
}

#[test]
fn sanitizer_flow_not_reported() {
    let src = "\
import fs from 'node:fs'
import path from 'node:path'
const files = fs.readdirSync('./data')
for (const f of files) {
  fs.readFileSync(path.join('./data', path.basename(f)))
}
";
    assert!(traversal_hits(src).is_empty(), "basename 消毒后不得误报");
}

#[test]
fn detects_computed_index_sink() {
    let src = "\
import fs from 'node:fs'
const files = fs.readdirSync('./data')
fs.writeFileSync(files[0], 'x')
";
    let hits = traversal_hits(src);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].1, vec!["source", "sink"]);
}

#[test]
fn clean_project_no_report() {
    assert!(
        traversal_hits("import fs from 'node:fs'\nfs.readFileSync('./config.json')\n").is_empty()
    );
}

#[test]
fn tables_have_no_overlap() {
    assert!(PATH_TRAVERSAL_TABLES.validate().is_ok());
    assert!(COMMAND_INJECTION_TABLES.validate().is_ok());
    assert!(SSRF_TABLES.validate().is_ok());
    assert!(PROTO_POLLUTION_TABLES.validate().is_ok());
}

// —— no-ssrf（CWE-918） ——

fn ssrf_hits(source: &str) -> Vec<Vec<&'static str>> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoSsrf.check(ctx) {
            out.push(d.path_events.iter().map(|e| e.kind).collect());
        }
    });
    out
}

#[test]
fn detects_ssrf_from_request_url() {
    // 全局 fetch + 成员 source
    let src = "\
export async function proxy(req) {
  return fetch(req.query.target)
}
";
    assert_eq!(ssrf_hits(src), [vec!["source", "sink"]]);
    // axios 命名空间形态
    let src = "\
import axios from 'axios'
export async function pull(req) {
  return axios.get(req.body.url)
}
";
    assert_eq!(ssrf_hits(src), [vec!["source", "sink"]]);
}

#[test]
fn clean_ssrf_not_reported() {
    let src = "\
export async function ok(req) {
  return fetch('https://api.internal/status')
}
";
    assert!(ssrf_hits(src).is_empty());
}

// —— no-prototype-pollution-merge（CWE-1321，sink_arg_index=1 模型） ——

fn proto_hits(source: &str) -> Vec<Vec<&'static str>> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoPrototypePollutionMerge.check(ctx) {
            out.push(d.path_events.iter().map(|e| e.kind).collect());
        }
    });
    out
}

#[test]
fn detects_proto_pollution_via_object_assign() {
    // 经典 CVE 形态：body 可控对象 merge 进 config——污染点在第二参数
    let src = "\
export function updateConfig(req, config) {
  Object.assign(config, req.body)
  return config
}
";
    assert_eq!(proto_hits(src), [vec!["source", "sink"]]);
}

#[test]
fn detects_proto_pollution_via_lodash() {
    let src = "\
import _ from 'lodash'
export function patch(req, doc) {
  return _.merge(doc, req.body)
}
";
    assert_eq!(proto_hits(src), [vec!["source", "sink"]]);
}

#[test]
fn clean_merge_not_reported() {
    let src = "\
export function safe(req, config) {
  Object.assign(config, { verbose: true })
  return config
}
";
    assert!(proto_hits(src).is_empty(), "非源实参不得报");
}

// —— no-command-injection（CWE-78，FR-303 硬门槛：成员表达式 source 模型首批） ——

fn injection_hits(source: &str) -> Vec<(u32, Vec<&'static str>)> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoCommandInjection.check(ctx) {
            out.push((d.span.start, d.path_events.iter().map(|e| e.kind).collect()));
        }
    });
    out
}

#[test]
fn detects_injection_from_express_member_source() {
    let src = "\
import { exec } from 'node:child_process'
export function handler(req) {
  exec(`ls ${req.query.name}`)
}
";
    let hits = injection_hits(src);
    assert_eq!(hits.len(), 1);
    // 链头 = 成员表达式 source（req.query），经模板串传播到 sink
    assert_eq!(hits[0].1, vec!["source", "propagation", "sink"]);
}

#[test]
fn detects_injection_from_hono_call_source() {
    // Hono 形态：c.req.query('cmd') 调用返回值污染 → 模板串 → 裸 execSync
    let src = "\
import { execSync } from 'node:child_process'
export function h(c) {
  const cmd = c.req.query('cmd')
  return execSync(`git log ${cmd}`)
}
";
    let hits = injection_hits(src);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].1, vec!["source", "propagation", "sink"]);
}

#[test]
fn clean_commands_not_reported() {
    let src = "\
import { exec } from 'node:child_process'
const fixed = 'ls -la'
export function run(cmd) {
  exec('ls -la')
  exec(fixed)
}
";
    assert!(injection_hits(src).is_empty(), "字面量与非源变量不得报");
}

// —— v0 边界补齐：解构传播 / 导入别名 / options 对象 / 回调参数污点 ——

#[test]
fn detects_destructuring_propagation() {
    // 对象解构：cmd 继承 req.query 污染（no-command-injection 轨）
    let src = "\
import { exec } from 'node:child_process'
export function handler(req) {
  const { cmd } = req.query
  exec(cmd)
}
";
    let hits = injection_hits(src);
    assert_eq!(hits.len(), 1, "对象解构绑定应继承污染");
    assert_eq!(hits[0].1, vec!["source", "sink"]);

    // 数组解构：first 继承 readdir 清单污染（no-path-traversal 轨）
    let src = "\
import fs from 'node:fs'
const files = fs.readdirSync('./data')
const [first] = files
fs.writeFileSync(first, 'x')
";
    let hits = traversal_hits(src);
    assert_eq!(hits.len(), 1, "数组解构绑定应继承污染");
    assert_eq!(hits[0].1, vec!["source", "sink"]);
}

#[test]
fn destructuring_from_clean_source_not_reported() {
    // 负面：解构自非污染源（字面量对象/数组）不得报
    let src = "\
import fs from 'node:fs'
const { a } = { a: './safe.txt' }
const [x] = ['also-safe.txt']
fs.readFileSync(a)
fs.readFileSync(x)
";
    assert!(traversal_hits(src).is_empty(), "解构自非污染源不得报");
}

#[test]
fn detects_import_default_and_namespace_alias() {
    // default 导入别名：fs2/p2 归一到 fs/path 标准名（source/propagator/sink 全链）
    let src = "\
import fs2 from 'node:fs'
import p2 from 'node:path'
const files = fs2.readdirSync('./data')
fs2.readFileSync(p2.join('./data', files[0]))
";
    let hits = traversal_hits(src);
    assert_eq!(hits.len(), 1, "default 导入别名应命中 sink");
    assert_eq!(hits[0].1, vec!["source", "propagation", "sink"]);

    // namespace 导入：fsp → fs
    let src = "\
import * as fsp from 'fs'
const files = fsp.readdirSync('./data')
fsp.writeFileSync(files[0], 'x')
";
    let hits = traversal_hits(src);
    assert_eq!(hits.len(), 1, "namespace 导入别名应命中 sink");
    assert_eq!(hits[0].1, vec!["source", "sink"]);
}

#[test]
fn alias_to_unknown_module_not_reported() {
    // 负面：别名表只收录函数表涉及的标准模块——fs-extra 不归一，不产生幻影 sink
    let src = "\
import fake from 'fs-extra'
fake.readFileSync('./config.json')
";
    assert!(traversal_hits(src).is_empty());
}

#[test]
fn detects_ssrf_via_axios_options_object() {
    // 裸调用 + options 对象 url 键污染（复核清单项）
    let src = "\
import axios from 'axios'
export async function pull(req) {
  return axios({ url: req.body.target, method: 'get' })
}
";
    assert_eq!(ssrf_hits(src), [vec!["source", "propagation", "sink"]]);

    // baseURL 键形态
    let src = "\
import axios from 'axios'
export async function pull(req) {
  return axios({ baseURL: req.query.host })
}
";
    assert_eq!(ssrf_hits(src), [vec!["source", "propagation", "sink"]]);
}

#[test]
fn clean_axios_options_not_reported() {
    // 负面：url 值为字面量 / 污染值不在 URL 语义键下 → 不报
    let src = "\
import axios from 'axios'
export async function ok(req) {
  axios({ url: '/api/safe', method: 'get' })
  axios({ timeout: req.query.ms })
}
";
    assert!(ssrf_hits(src).is_empty());
}

#[test]
fn detects_arrow_callback_param_taint() {
    // map 回调参数继承容器污染（容器 = readdir source）
    let src = "\
import fs from 'node:fs'
const files = fs.readdirSync('./data')
files.map((f) => fs.readFileSync(f))
";
    let hits = traversal_hits(src);
    assert_eq!(hits.len(), 1, "map 回调参数应继承容器污染");
    assert_eq!(hits[0].1, vec!["source", "sink"]);
}

#[test]
fn clean_arrow_callback_not_reported() {
    // 负面：回调内未使用污染参数；容器非污染（字面量数组）不得驱动参数污点
    let src = "\
import fs from 'node:fs'
const files = fs.readdirSync('./data')
files.map((f) => fs.readFileSync('safe.txt'))
";
    assert!(traversal_hits(src).is_empty());
    let src = "\
import fs from 'node:fs'
const names = ['a', 'b']
names.forEach((n) => fs.readFileSync(n))
";
    assert!(
        traversal_hits(src).is_empty(),
        "非污染容器不得驱动回调参数污点"
    );
}

// —— arch-boundaries（T2.4） ——

#[test]
fn arch_zone_boundary_violation_and_allow() {
    let cfg: ArchConfig = serde_json::from_str(
        r#"{"zones":[
                {"name":"core","match":["src/core/**"],"allow":["src/core/**"]},
                {"name":"ui","match":["src/ui/**"],"allow":["src/core/**"]}
            ]}"#,
    )
    .unwrap();
    let allocator = oxc_allocator::Allocator::default();

    // core → ui：越界（ui 不在 core 的 allow）
    let mut out = Vec::new();
    crate::context::with_context(
        &allocator,
        "src/core/a.ts",
        "import { x } from '../ui/b'\n",
        |ctx| {
            out = crate::analysis::arch::run(ctx, &cfg, &[]);
        },
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].rule_id, "lintsight-engine/arch-boundaries");
    assert!(out[0].message.contains("'core' → 'ui'"));

    // ui → core：allow 放行
    let mut out = Vec::new();
    crate::context::with_context(
        &allocator,
        "src/ui/b.ts",
        "import { x } from '../core/a'\nimport 'lodash'\n",
        |ctx| {
            out = crate::analysis::arch::run(ctx, &cfg, &[]);
        },
    );
    assert!(out.is_empty(), "allow 内 + 裸说明符不得报告");

    // 未归 zone 文件不受约束
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "src/other/c.ts", "import '../ui/b'\n", |ctx| {
        out = crate::analysis::arch::run(ctx, &cfg, &[]);
    });
    assert!(out.is_empty());
}

#[test]
fn arch_alias_via_tsconfig_paths() {
    // importer（app）与目标（lib）都要归 zone：别名解析后 app→lib 越界
    let cfg: ArchConfig = serde_json::from_str(
        r#"{"zones":[
                {"name":"app","match":["src/app/**"],"allow":[]},
                {"name":"lib","match":["src/lib/**"],"allow":["src/app/**"]}
            ]}"#,
    )
    .unwrap();
    let ts_paths: Vec<TsPathMapping> =
        serde_json::from_str(r#"[{"pattern":"@lib/*","targets":["src/lib/*"]}]"#).unwrap();
    let allocator = oxc_allocator::Allocator::default();

    // 别名 import 兜底解析后命中 zone 边界（FR-304）
    let mut out = Vec::new();
    crate::context::with_context(
        &allocator,
        "src/app/a.ts",
        "import { x } from '@lib/util'\n",
        |ctx| {
            out = crate::analysis::arch::run(ctx, &cfg, &ts_paths);
        },
    );
    assert_eq!(out.len(), 1);
    // message 含解析后的目标路径（比别名 specifier 更可定位）与 zone 对
    assert!(out[0].message.contains("src/lib/util"));
    assert!(out[0].message.contains("'app' → 'lib'"));

    // 无 ts_paths 时同名 import 维持跳过（v0 语义回归哨兵）
    let mut out = Vec::new();
    crate::context::with_context(
        &allocator,
        "src/app/a.ts",
        "import { x } from '@lib/util'\n",
        |ctx| {
            out = crate::analysis::arch::run(ctx, &cfg, &[]);
        },
    );
    assert!(out.is_empty());
}
