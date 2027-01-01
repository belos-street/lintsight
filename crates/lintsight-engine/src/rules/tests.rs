use super::taint::{
    COMMAND_INJECTION_TABLES, NO_CODE_INJECTION_TABLES, NO_HTML_INJECTION_TABLES,
    PATH_TRAVERSAL_TABLES, PROTO_POLLUTION_TABLES, SSRF_TABLES,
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

#[test]
fn detects_function_constructor_call_and_new() {
    let spans = hits("Function('return 1')()\n");
    assert_eq!(spans.len(), 1, "Function(...) 直接调用应命中");
    assert_eq!(spans[0].start, 0);

    let spans = hits("new Function('return 1')\n");
    assert_eq!(spans.len(), 1, "new Function(...) 构造应命中");
    assert_eq!(spans[0].start, 0);

    // 普通函数声明/成员调用不受影响
    assert!(hits("const F = function () {}\nF()\n").is_empty());
    assert!(hits("foo.Function('1')\n").is_empty());
}

#[test]
fn no_eval_works_in_tsx_and_jsx() {
    for (path, src) in [
        (
            "a.tsx",
            "type P = { x: string }\nexport const C = (p: P) => <div>{eval(p.x)}</div>\n",
        ),
        (
            "a.jsx",
            "export const C = (p) => <section>{eval(p.x)}</section>\n",
        ),
    ] {
        let allocator = oxc_allocator::Allocator::default();
        let mut spans = Vec::new();
        crate::context::with_context(&allocator, path, src, |ctx| {
            spans = NoEval.check(ctx).into_iter().map(|d| d.span).collect();
        });
        assert_eq!(spans.len(), 1, "{path} 应命中 no-eval");
    }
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
    let hits = redirect_hits("function handler(req, res) {\n  res.redirect(req.query.to)\n}\n");
    assert_eq!(hits.len(), 1);
}

#[test]
fn redirect_ignores_literal_and_sanitized() {
    // 字面量目标（静态配置跳转）不报
    assert!(
        redirect_hits("function handler(req, res) {\n  res.redirect('/profile')\n}\n").is_empty()
    );
    // 未污染变量不报
    assert!(redirect_hits("function handler(req, res) {\n  res.redirect(url)\n}\n").is_empty());
}

#[test]
fn redirect_ignores_anchored_concat() {
    // M3 误报分析反哺（express mvc 实况）：字面量前缀锚定拼接无法逃逸为站外
    // URL（`//evil.com` 拼进 `/user/` 前缀后仍是相对路径）→ 非开放重定向
    assert!(
        redirect_hits("function handler(req, res) {\n  res.redirect('/user/' + id)\n}\n")
            .is_empty(),
        "字面量前缀锚定 concat 清洁"
    );
    assert!(
        redirect_hits("function handler(req, res) {\n  res.redirect(`/user/${id}`)\n}\n")
            .is_empty(),
        "模板串首段锚定清洁"
    );
    // 对照：整段可变量仍报（锚定语义只豁免拼接形态）
    assert_eq!(
        redirect_hits("function handler(req, res) {\n  res.redirect(req.query.url)\n}\n").len(),
        1
    );
}

#[test]
fn redirect_reports_escapable_prefix_concat() {
    // M3 review 发现 ①②：锚定前缀可逃逸形态不得豁免——
    // `/`+`/evil.com` = 协议相对 URL；`''`/`' '` 前缀等于未锚定（URL 解析剥前导空白）。
    for prefix in ["/", "//", "", " "] {
        let src = format!(
            "function handler(req, res) {{\n  res.redirect('{prefix}' + req.query.to)\n}}\n"
        );
        assert_eq!(
            redirect_hits(&src).len(),
            1,
            "concat 前缀 {prefix:?} 可逃逸，锚定豁免不适用"
        );
    }
    // 模板串首静态段同判据（两分支防护对齐）
    for prefix in ["/", "//", "", " "] {
        let src = format!(
            "function handler(req, res) {{\n  res.redirect(`{prefix}${{req.query.to}}`)\n}}\n"
        );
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
        &[],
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
    assert!(NO_HTML_INJECTION_TABLES.validate().is_ok());
    assert!(NO_CODE_INJECTION_TABLES.validate().is_ok());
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

// —— O1a 绑定感知解析（strict） ——

fn command_events(source: &str) -> Vec<Vec<(String, String)>> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoCommandInjection.check(ctx) {
            out.push(
                d.path_events
                    .iter()
                    .map(|e| (e.kind.to_string(), e.node.clone()))
                    .collect(),
            );
        }
    });
    out
}

fn traversal_events(source: &str) -> Vec<Vec<(String, String)>> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, "a.ts", source, |ctx| {
        for d in NoPathTraversal.check(ctx) {
            out.push(
                d.path_events
                    .iter()
                    .map(|e| (e.kind.to_string(), e.node.clone()))
                    .collect(),
            );
        }
    });
    out
}

#[test]
fn detects_named_child_process_alias_and_canonical_event_node() {
    let src = "\
import { exec as run } from 'node:child_process'
export function handler(req) {
  run(req.query.cmd)
}
";
    let events = command_events(src);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0][0], ("source".into(), "req.query".into()));
    assert_eq!(
        events[0].last().cloned(),
        Some(("sink".into(), "child_process.exec".into()))
    );
}

#[test]
fn detects_named_fs_source_and_sink_and_canonical_event_nodes() {
    let src = "\
import { readdirSync as rd, readFileSync as rf } from 'node:fs'
const files = rd('.')
rf(files[0])
";
    let events = traversal_events(src);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0][0], ("source".into(), "fs.readdirSync".into()));
    assert_eq!(
        events[0].last().cloned(),
        Some(("sink".into(), "fs.readFileSync".into()))
    );
}

#[test]
fn detects_require_destructured_fs_and_inside_function() {
    let src = "\
const { readdirSync: rd, readFileSync: rf } = require('fs')
const files = rd('.')
rf(files[0])
";
    assert_eq!(traversal_hits(src).len(), 1);

    let src = "\
export function load() {
  const fs = require('node:fs')
  const files = fs.readdirSync('.')
  fs.readFileSync(files[0])
}
";
    assert_eq!(traversal_hits(src).len(), 1);
}

#[test]
fn detects_require_child_process_and_destructured_alias() {
    let src = "\
const cp = require('node:child_process')
export function handler(req) {
  cp.exec(req.query.cmd)
}
";
    assert_eq!(injection_hits(src).len(), 1);

    let src = "\
const { exec: run } = require('node:child_process')
export function handler(req) {
  run(req.query.cmd)
}
";
    let hits = injection_hits(src);
    assert_eq!(hits.len(), 1);
    assert_eq!(
        command_events(src)[0].last().unwrap().1,
        "child_process.exec"
    );
}

#[test]
fn detects_named_path_propagator_and_sanitizer() {
    let src = "\
import { readdirSync, writeFileSync } from 'node:fs'
import { join as pjoin } from 'node:path'
const files = readdirSync('.')
writeFileSync(pjoin('.', files[0]), 'x')
";
    assert_eq!(traversal_hits(src).len(), 1);

    let src = "\
import { readdirSync, readFileSync } from 'node:fs'
import { basename as bn } from 'node:path'
const files = readdirSync('.')
readFileSync(bn(files[0]))
";
    assert!(traversal_hits(src).is_empty(), "命名导入 sanitizer 应生效");
}

#[test]
fn detects_axios_named_default_require_and_direct_call() {
    let named = "\
import { get as axGet } from 'axios'
export async function handler(req) {
  return axGet(req.query.url)
}
";
    assert_eq!(ssrf_hits(named).len(), 1);

    let default_direct = "\
import axios from 'axios'
export async function handler(req) {
  return axios(req.query.url)
}
";
    assert_eq!(ssrf_hits(default_direct).len(), 1);

    let cjs = "\
const ax = require('axios')
export async function handler(req) {
  return ax.get(req.query.url)
}
";
    assert_eq!(ssrf_hits(cjs).len(), 1);
}

#[test]
fn detects_lodash_named_merge() {
    let src = "\
import { merge as m } from 'lodash'
export function handler(req) {
  return m({}, req.body)
}
";
    assert_eq!(proto_hits(src), [vec!["source", "sink"]]);
}

#[test]
fn rejects_custom_exec_and_local_bindings() {
    // 自定义同名 exec（无 import）不命中
    let src = "\
function exec(x: string) { return x }
export function handler(req) {
  exec(req.query.cmd)
}
";
    assert!(injection_hits(src).is_empty());

    // 局部 req 对象不是请求参数
    let src = "\
import { exec } from 'node:child_process'
const req = { query: { cmd: 'ls' } }
exec(req.query.cmd)
";
    assert!(injection_hits(src).is_empty());
}

#[test]
fn rejects_arbitrary_object_req_query_and_local_res_and_shadow_fetch() {
    let src = "\
export function handler(foo) {
  return fetch(foo.req.query.target)
}
";
    assert!(ssrf_hits(src).is_empty());

    let src = "\
const res = { redirect: (x: string) => x }
export function handler(req) {
  res.redirect(req.query.to)
}
";
    assert!(redirect_hits(src).is_empty());

    let src = "\
export function handler(req) {
  const fetch = (x: string) => x
  return fetch(req.query.target)
}
";
    assert!(ssrf_hits(src).is_empty());
}

#[test]
fn rejects_local_relative_unknown_package_node_nonbuiltin_and_dynamic_bindings() {
    let local = "\
import fs from './fs'
const files = fs.readdirSync('.')
fs.readFileSync(files[0])
";
    assert!(traversal_hits(local).is_empty());

    let unknown = "\
import fake from 'fs-extra'
const files = fake.readdirSync('.')
fake.readFileSync(files[0])
";
    assert!(traversal_hits(unknown).is_empty());

    let node_nonbuiltin = "\
const ax = require('node:axios')
export async function handler(req) {
  return ax({ url: req.body.target })
}
";
    assert!(ssrf_hits(node_nonbuiltin).is_empty());

    let dynamic = "\
const fs = require(getFs())
const files = fs.readdirSync('.')
fs.readFileSync(files[0])
";
    assert!(traversal_hits(dynamic).is_empty());

    let dynamic_var = "\
const fs = getFs()
const files = fs.readdirSync('.')
fs.readFileSync(files[0])
";
    assert!(traversal_hits(dynamic_var).is_empty());
}

#[test]
fn rejects_type_only_and_mixed_type_only_keeps_value_binding() {
    let type_only = "\
import type { exec } from 'node:child_process'
export function handler(req) {
  exec(req.query.cmd)
}
";
    assert!(injection_hits(type_only).is_empty());

    let mixed = "\
import { type T, readdirSync, readFileSync } from 'node:fs'
const files = readdirSync('.')
readFileSync(files[0])
";
    let events = traversal_events(mixed);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0][0], ("source".into(), "fs.readdirSync".into()));
}

#[test]
fn renamed_typed_params_use_framework_roles_with_original_display() {
    let src = "\
export function handler(q: Request, r: Response) {
  r.redirect(q.query.u)
}
";
    let hits = redirect_hits(src);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].1.first().map(String::as_str), Some("q.query"));
    assert_eq!(hits[0].1.last().map(String::as_str), Some("r.redirect"));
}

#[test]
fn hono_context_source_uses_matched_pair_req_query() {
    let src = "\
import { execSync } from 'node:child_process'
export function h(c) {
  const cmd = c.req.query('cmd')
  return execSync(`git ${cmd}`)
}
";
    let events = command_events(src);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0][0], ("source".into(), "req.query".into()));
    assert_eq!(
        events[0].last().cloned(),
        Some(("sink".into(), "child_process.execSync".into()))
    );
}

#[test]
fn context_request_chain_and_request_response_standard_names() {
    let ctx_chain = "\
export function h(ctx) {
  return fetch(ctx.request.body.url)
}
";
    let allocator = oxc_allocator::Allocator::default();
    let mut nodes = Vec::new();
    crate::context::with_context(&allocator, "a.ts", ctx_chain, |ctx| {
        for d in NoSsrf.check(ctx) {
            nodes = d.path_events.into_iter().map(|e| e.node).collect();
        }
    });
    assert_eq!(nodes.first().map(String::as_str), Some("ctx.request"));

    let request_body = "\
export function h(request) {
  return fetch(request.body.url)
}
";
    let allocator = oxc_allocator::Allocator::default();
    let mut nodes = Vec::new();
    crate::context::with_context(&allocator, "a.ts", request_body, |ctx| {
        for d in NoSsrf.check(ctx) {
            nodes = d.path_events.into_iter().map(|e| e.node).collect();
        }
    });
    assert_eq!(nodes.first().map(String::as_str), Some("request.body"));

    let response_redirect = "\
export function h(response, req) {
  response.redirect(req.query.u)
}
";
    let hits = redirect_hits(response_redirect);
    assert_eq!(hits.len(), 1);
    assert_eq!(
        hits[0].1.last().map(String::as_str),
        Some("response.redirect")
    );
}

#[test]
fn class_method_handler_and_block_scope_shadowing() {
    let class_method = "\
class C {
  m(req, res) {
    res.redirect(req.query.u)
  }
}
";
    assert_eq!(redirect_hits(class_method).len(), 1);

    let block_shadow = "\
export function h(req) {
  if (req) {
    const req = { query: { target: 'x' } }
    return fetch(req.query.target)
  }
}
";
    assert!(ssrf_hits(block_shadow).is_empty());

    let block_res = "\
export function h(req, res) {
  {
    const res = { redirect: (x: string) => x }
    res.redirect(req.query.u)
  }
}
";
    assert!(redirect_hits(block_res).is_empty());
}

#[test]
fn require_direct_member_and_fs_promises_forms() {
    let direct = "\
const files = require('node:fs').readdirSync('.')
require('node:fs').readFileSync(files[0])
";
    assert_eq!(traversal_hits(direct).len(), 1);

    let named = "\
import fs from 'node:fs'
import { readFile } from 'node:fs/promises'
const files = fs.readdirSync('.')
readFile(files[0])
";
    assert_eq!(traversal_hits(named).len(), 1);

    let cjs = "\
const fs = require('node:fs')
const fsp = require('fs/promises')
const files = fs.readdirSync('.')
fsp.readFile(files[0])
";
    assert_eq!(traversal_hits(cjs).len(), 1);

    let member = "\
import fs from 'node:fs'
const files = fs.readdirSync('.')
fs.promises.readFile(files[0])
";
    assert_eq!(traversal_hits(member).len(), 1);
}

#[test]
fn rejects_fs_promises_nested_destructuring_and_shadowed_require_and_unbound_fs() {
    let nested = "\
import fs from 'node:fs'
const files = fs.readdirSync('.')
const { promises: fsp } = require('fs')
fsp.readFile(files[0])
";
    assert!(traversal_hits(nested).is_empty());

    let shadowed_require = "\
export function h() {
  const require = () => ({})
  const fs = require('node:fs')
  const files = fs.readdirSync('.')
  fs.readFileSync(files[0])
}
";
    assert!(traversal_hits(shadowed_require).is_empty());

    let unbound = "\
const files = fs.readdirSync('.')
fs.readFileSync(files[0])
";
    assert!(traversal_hits(unbound).is_empty());
}

#[test]
fn global_fetch_keeps_legacy_event_node() {
    let src = "\
export function handler(req) {
  return fetch(req.query.target)
}
";
    let allocator = oxc_allocator::Allocator::default();
    let mut nodes = Vec::new();
    crate::context::with_context(&allocator, "a.ts", src, |ctx| {
        for d in NoSsrf.check(ctx) {
            nodes = d.path_events.into_iter().map(|e| e.node).collect();
        }
    });
    assert_eq!(nodes, vec!["req.query".to_string(), ".fetch".to_string()]);
}

// —— O1b 字段/属性敏感传播 + 局部函数摘要 + sanitizer 扩展 ——

#[test]
fn field_sensitive_object_literal_prevents_unrelated_field_leak() {
    let src = "\
import { exec } from 'node:child_process'
export function handler(req) {
  const opts = { cmd: req.query.cmd, safe: 'ok' }
  exec(opts.cmd)
  exec(opts.safe)
}
";
    let hits = injection_hits(src);
    assert_eq!(
        hits.len(),
        1,
        "只应报告 opts.cmd，不得把 opts.safe 整对象污染"
    );
}

#[test]
fn field_sensitive_destructuring_projects_fields() {
    let src = "\
import { exec } from 'node:child_process'
export function handler(req) {
  const opts = { cmd: req.query.cmd, safe: 'ok' }
  const { cmd, safe } = opts
  exec(cmd)
  exec(safe)
}
";
    assert_eq!(injection_hits(src).len(), 1);
}

#[test]
fn field_sensitive_options_url_keys_filter() {
    let src = "\
import axios from 'axios'
export async function handler(req) {
  axios({ url: req.body.target, timeout: req.query.ms })
  axios({ timeout: req.query.ms })
}
";
    assert_eq!(
        ssrf_hits(src).len(),
        1,
        "url 字段污染命中；timeout 无关字段不得误报 options 对象 SSRF"
    );
}

#[test]
fn field_sensitive_nested_path_projection() {
    let src = "\
export async function handler(req) {
  const opts = { url: { nested: req.body.target }, safe: 'ok' }
  fetch(opts.url.nested)
  fetch(opts.url.safe)
}
";
    assert_eq!(ssrf_hits(src).len(), 1);
}

#[test]
fn field_sensitive_path_depth_truncation_is_conservative() {
    let src = "\
export async function handler(req) {
  const opts = { url: { a: { b: { c: req.body.target } } } }
  fetch(opts.url.a.b.c)
  fetch(opts.url.a.other)
}
";
    assert_eq!(ssrf_hits(src).len(), 1);
}

#[test]
fn field_sensitive_options_variable_vs_unrelated_field() {
    let src = "\
import axios from 'axios'
export async function handler(req) {
  const opts = { url: req.body.target }
  axios(opts)
  const clean = { timeout: req.query.ms }
  axios(clean)
}
";
    assert_eq!(ssrf_hits(src).len(), 1);
}

#[test]
fn field_sensitive_member_assignment() {
    let src = "\
import { exec } from 'node:child_process'
export function handler(req) {
  const opts = {}
  opts.cmd = req.query.cmd
  exec(opts.cmd)
  exec(opts.safe)
}
";
    assert_eq!(injection_hits(src).len(), 1);
}

#[test]
fn numeric_sanitizers_clean_injection_sinks() {
    let src = "\
import { exec } from 'node:child_process'
export function handler(req) {
  exec('echo ' + parseInt(req.query.id))
}
";
    assert!(injection_hits(src).is_empty());

    let src = "\
import fs from 'node:fs'
const files = fs.readdirSync('.')
fs.readFileSync(Number(files[0]))
";
    assert!(traversal_hits(src).is_empty());

    let src = "\
export function handler(req) {
  return fetch('https://example.test/' + parseFloat(req.query.id))
}
";
    assert!(ssrf_hits(src).is_empty());
}

#[test]
fn local_function_pass_through_and_arrow_wrapper() {
    let src = "\
import { exec } from 'node:child_process'
function pass(x) { return x }
export function handler(req) {
  exec(pass(req.query.cmd))
}
";
    let hits = injection_hits(src);
    assert_eq!(hits.len(), 1);

    let src = "\
import { exec } from 'node:child_process'
const wrap = (x) => 'echo ' + x
export function handler(req) {
  exec(wrap(req.query.cmd))
}
";
    let hits = injection_hits(src);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].1, vec!["source", "propagation", "sink"]);
}

#[test]
fn local_function_sanitizer_return_is_clean() {
    let src = "\
import path from 'node:path'
import fs from 'node:fs'
function clean(x) { return path.basename(x) }
const files = fs.readdirSync('.')
files.map((f) => fs.readFileSync(clean(f)))
";
    assert!(traversal_hits(src).is_empty());
}

#[test]
fn local_function_mixed_sanitizer_chain_keeps_sanitizer_event() {
    let src = "\
import path from 'node:path'
import fs from 'node:fs'
function mix(x) { return x + path.basename(x) }
const files = fs.readdirSync('.')
fs.readFileSync(mix(files[0]))
";
    let events = traversal_events(src);
    assert_eq!(events.len(), 1);
    let kinds: Vec<&str> = events[0].iter().map(|(k, _)| k.as_str()).collect();
    assert!(kinds.contains(&"source"));
    assert!(
        kinds.contains(&"sanitizer"),
        "混合 sanitizer 痕迹应保留在链中"
    );
    assert!(kinds.contains(&"sink"));
}

#[test]
fn local_function_side_effect_sink() {
    let src = "\
import { exec } from 'node:child_process'
function run(cmd) {
  exec(cmd)
}
export function handler(req) {
  run(req.query.cmd)
}
";
    assert_eq!(injection_hits(src).len(), 1);
}

#[test]
fn local_function_calls_do_not_leak_previous_argument_taint() {
    let src = "\
import { exec } from 'node:child_process'
function pass(x) { return x }
export function handler(req) {
  exec(pass(req.query.cmd))
  exec(pass('safe'))
}
";
    assert_eq!(injection_hits(src).len(), 1);
}

#[test]
fn local_function_recursion_is_cut_off() {
    let src = "\
import { exec } from 'node:child_process'
function rec(x) { return rec(x) }
export function handler(req) {
  exec(rec(req.query.cmd))
}
";
    assert!(injection_hits(src).is_empty());
}

#[test]
fn local_function_destructured_param_projects_field() {
    let src = "\
import { exec } from 'node:child_process'
function pick({ cmd }) { return cmd }
export function handler(req) {
  exec(pick(req.query))
}
";
    assert_eq!(injection_hits(src).len(), 1);

    let src = "\
import { exec } from 'node:child_process'
function field(x) { return x.cmd }
export function handler(req) {
  exec(field({ cmd: req.query.cmd, safe: 'ok' }))
  exec(field({ cmd: 'safe' }))
}
";
    assert_eq!(injection_hits(src).len(), 1);
}

#[test]
fn local_function_side_effect_updates_outer_state() {
    let src = "\
import { exec } from 'node:child_process'
let saved = ''
function remember(x) {
  saved = x
}
export function handler(req) {
  remember(req.query.cmd)
  exec(saved)
}
";
    assert_eq!(injection_hits(src).len(), 1);
}

#[test]
fn local_function_recursive_nested_call_is_one_level_boundary() {
    let src = "\
import { exec } from 'node:child_process'
function pass(x) { return x }
function outer(x) { return pass(x) }
export function handler(req) {
  exec(outer(req.query.cmd))
}
";
    assert!(
        injection_hits(src).is_empty(),
        "仅同文件一层摘要：嵌套局部函数调用不继续展开（保守边界）"
    );
}

// —— O1b 新 checker：no-html-injection / no-code-injection + TSX/JSX 语义 ——

fn html_hits_in(path: &str, source: &str) -> Vec<(u32, Vec<&'static str>)> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, path, source, |ctx| {
        for d in NoHtmlInjection.check(ctx) {
            out.push((d.span.start, d.path_events.iter().map(|e| e.kind).collect()));
        }
    });
    out
}

fn code_hits_in(path: &str, source: &str) -> Vec<(u32, Vec<&'static str>)> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, path, source, |ctx| {
        for d in NoCodeInjection.check(ctx) {
            out.push((d.span.start, d.path_events.iter().map(|e| e.kind).collect()));
        }
    });
    out
}

fn injection_hits_in(path: &str, source: &str) -> Vec<(u32, Vec<&'static str>)> {
    let allocator = oxc_allocator::Allocator::default();
    let mut out = Vec::new();
    crate::context::with_context(&allocator, path, source, |ctx| {
        for d in NoCommandInjection.check(ctx) {
            out.push((d.span.start, d.path_events.iter().map(|e| e.kind).collect()));
        }
    });
    out
}

#[test]
fn html_injection_dom_document_and_response_boundary_cases() {
    let dom = "\
export function handler(req) {
  const el = document.getElementById('x')
  el.innerHTML = req.query.name
}
";
    assert_eq!(html_hits_in("a.ts", dom).len(), 1);

    let document_write = "\
export function handler(req) {
  document.write(req.query.name)
}
";
    assert_eq!(html_hits_in("a.ts", document_write).len(), 1);

    // 评审收窄：服务端响应 sink 未建模（res.send 可为 JSON/纯文本；res.end 可非 HTML）
    let response_boundary = "\
export function handler(req, res) {
  res.writeHead(404, { 'Content-Type': 'text/plain;charset=UTF-8' })
  res.end(req.query.name)
  res.send({ data: req.query.name })
  res.send(req.query.name)
}
";
    assert!(
        html_hits_in("a.ts", response_boundary).is_empty(),
        "响应 sink 不在 no-html-injection O1b 模型内（需 Content-Type/框架上下文）"
    );

    let clean = "\
export function handler(req) {
  const el = document.getElementById('x')
  el.innerHTML = '<b>static</b>'
  document.write(String(Number(req.query.id)))
}
";
    assert!(html_hits_in("a.ts", clean).is_empty());
}

#[test]
fn html_injection_react_jsx_dangerously_set_inner_html() {
    let src = "\
export function Card(req: any) {
  return <div dangerouslySetInnerHTML={{ __html: req.query.html }} />
}
";
    assert_eq!(html_hits_in("a.tsx", src).len(), 1);

    let clean = "\
export function Card(req: any) {
  return <div dangerouslySetInnerHTML={{ __html: '<b>safe</b>' }}>{req.query.label}</div>
}
";
    assert!(html_hits_in("a.tsx", clean).is_empty());
}

#[test]
fn code_injection_eval_new_function_and_vm_with_negatives() {
    let eval_src = "\
export function handler(req) {
  return eval(req.query.code)
}
";
    assert_eq!(code_hits_in("a.ts", eval_src).len(), 1);

    let new_fn = "\
export function handler(req) {
  return new Function(req.query.code)
}
";
    assert_eq!(code_hits_in("a.ts", new_fn).len(), 1);

    let vm_src = "\
import vm from 'node:vm'
export function handler(req) {
  return vm.runInNewContext(req.query.code, {})
}
";
    assert_eq!(code_hits_in("a.ts", vm_src).len(), 1);

    let clean = "\
function eval(x) { return x }
export function handler(req) {
  return eval(parseInt(req.query.code))
}
";
    assert!(code_hits_in("a.ts", clean).is_empty());
}

#[test]
fn jsx_attribute_and_child_expression_propagation() {
    let src = "\
import { exec } from 'node:child_process'
export function Link(req: any) {
  return exec(<a href={req.query.url}>{req.query.cmd}</a>)
}
";
    let hits = injection_hits_in("a.tsx", src);
    assert_eq!(hits.len(), 1, "JSX 属性/子表达式容器污点应传播到元素值");

    let clean = "\
import { exec } from 'node:child_process'
export function Link() {
  return exec(<a href=\"https://example.test\">safe</a>)
}
";
    assert!(injection_hits_in("a.tsx", clean).is_empty());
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

// —— O5 鲁棒性：worklist 预算哨兵 / 回调递归深度 / 解析边界输入 ——

#[test]
fn worklist_budget_guard_triggers_and_normal_loop_converges() {
    let allocator = oxc_allocator::Allocator::default();
    crate::context::with_context(&allocator, "a.ts", READDIR_JOIN_READ, |ctx| {
        // 正常预算：回边不动点收敛，命中 sink 且不触限
        let (hits, hit_limit) = crate::taint::run_with_budget(ctx, &PATH_TRAVERSAL_TABLES, 10_000);
        assert_eq!(hits.len(), 1);
        assert!(!hit_limit, "正常 loop 不应触发 max_iters 哨兵");

        // 预算 0/1：哨兵必须立刻截断返回，不挂起
        let (_, hit_zero) = crate::taint::run_with_budget(ctx, &PATH_TRAVERSAL_TABLES, 0);
        assert!(hit_zero, "预算 0 应立即触限");
        let (_, hit_one) = crate::taint::run_with_budget(ctx, &PATH_TRAVERSAL_TABLES, 1);
        assert!(hit_one, "多基本块 loop 在预算 1 时应触限");
    });
}

fn nested_callback_source(depth: usize) -> String {
    // 每一层容器都是上一层回调参数（污染只能沿嵌套重放链传递），
    // 避免顶层并列遍历其他 map 调用绕过递归深度限制。
    let mut src =
        String::from("import fs from 'node:fs'\nconst files = fs.readdirSync('./data')\nfiles");
    for i in 0..depth {
        src.push_str(&format!(".map((a{i}) => "));
        if i + 1 == depth {
            src.push_str(&format!("fs.readFileSync(a{i})"));
        } else {
            src.push_str(&format!("a{i}"));
        }
    }
    for _ in 0..depth {
        src.push(')');
    }
    src.push('\n');
    src
}

#[test]
fn replay_callback_body_recursion_depth_is_bounded() {
    let depth = crate::taint::MAX_CALLBACK_DEPTH;
    assert!(depth >= 2);
    assert_eq!(
        traversal_hits(&nested_callback_source(depth)).len(),
        1,
        "限内嵌套回调应正常传播命中"
    );
    assert!(
        traversal_hits(&nested_callback_source(depth + 2)).is_empty(),
        "超过回调递归深度上限应保守截断（不栈溢出/不无限递归）"
    );
}

fn analyze_default_file(path: &str, source: &str) -> Vec<crate::protocol::Diagnostic> {
    let allocator = oxc_allocator::Allocator::default();
    let rules = registry(None, &[], None);
    crate::analyze::analyze_file(&allocator, path, source, rules.as_slice(), &[], false).diagnostics
}

#[test]
fn many_callback_replays_deterministic_and_complete() {
    let mut src =
        String::from("import fs from 'node:fs'\nconst files = fs.readdirSync('./data')\n");
    for i in 0..120 {
        src.push_str(&format!("files.map((f{i}) => fs.readFileSync(f{i}))\n"));
    }
    let first = traversal_hits(&src);
    let second = traversal_hits(&src);
    assert_eq!(first.len(), 120, "120 个回调 sink 均应命中");
    assert_eq!(
        first.iter().map(|h| h.0).collect::<Vec<_>>(),
        second.iter().map(|h| h.0).collect::<Vec<_>>(),
        "span 索引回调重放结果必须确定性一致"
    );
}

#[test]
fn boundary_source_inputs_do_not_panic() {
    let depth = 200;
    let mut deep = String::new();
    deep.push_str(&format!(
        "const a = {}1{};\n",
        "(".repeat(depth),
        ")".repeat(depth)
    ));
    deep.push_str(&format!(
        "const b = {}1{};\n",
        "[".repeat(depth),
        "]".repeat(depth)
    ));
    deep.push_str(&format!(
        "const c = {}1{};\n",
        "{x:".repeat(depth),
        "}".repeat(depth)
    ));
    deep.push_str(&format!(
        "const d = {}1{};\n",
        "a ? 1 : (".repeat(depth),
        ")".repeat(depth)
    ));
    let long_line = format!("const s = '{}'\n", "a".repeat(100_000));
    let invalid = "function {{{ const = ; @@@\nexport default (\n";
    let cases: [(&str, &str); 5] = [
        ("empty", ""),
        ("comments-only", "// only comment\n/* block */\n"),
        ("long-single-line", &long_line),
        ("deep-nested-200", &deep),
        ("invalid-syntax", invalid),
    ];
    for (name, source) in cases {
        let diags = analyze_default_file("a.ts", source);
        assert!(diags.is_empty(), "{name} 不应产生诊断或 panic");
    }
}
