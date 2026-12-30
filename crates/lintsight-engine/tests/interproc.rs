//! O1c 跨文件/跨过程 taint 集成验收：
//! - ≥3 个跨文件真阳性（wrapper sink / helper 返回 source / passthrough / 多跳 + namespace/default/reexport）；
//! - ≥3 个 FP 防护（字面量实参 / sanitizer / 忽略实参返回清洁 / 未解析模块）；
//! - 协议：跨文件 PathEvent.file 仅在不同文件事件输出；同文件事件省略。

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "lintsight-interproc-{tag}-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn write(&self, rel: &str, content: &str) {
        let abs = self.path.join(rel);
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(abs, content).unwrap();
    }

    fn run(&self, files: &[&str], extra_args: &[&str]) -> Output {
        let stdin = serde_json::json!({
            "files": files,
            "arch": null,
            "tsPaths": null
        })
        .to_string();
        let mut args: Vec<String> = vec!["--root".into(), self.path.to_string_lossy().into()];
        args.extend(extra_args.iter().map(|s| s.to_string()));
        let mut child = Command::new(env!("CARGO_BIN_EXE_lintsight-engine"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn engine");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn diagnostics(out: &Output) -> Vec<serde_json::Value> {
    assert!(
        out.status.success(),
        "engine failed: stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout.clone())
        .unwrap()
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v.get("type").and_then(|t| t.as_str()) == Some("diagnostic"))
        .collect()
}

#[test]
fn cross_file_true_positives_and_protocol_file_field() {
    let dir = TempDir::new("tp");
    dir.write(
        "src/run.ts",
        "\
import { exec } from 'node:child_process'
export function run(cmd) {
  exec(cmd)
}
export function getInput(req) {
  return req.query.cmd
}
export function passthrough(x) {
  return x
}
export default function defaultRun(cmd) {
  exec(cmd)
}
",
    );
    dir.write(
        "src/reexp.ts",
        "\
export { run as forward } from './run'
",
    );
    dir.write(
        "src/handler.ts",
        "\
import { exec } from 'node:child_process'
import runDefault, { run, getInput, passthrough } from './run'
import * as util from './run'
import { forward } from './reexp'
export function handler(req) {
  run(req.query.cmd1)
  const cmd = getInput(req)
  exec(cmd)
  const passed = passthrough(req.query.cmd2)
  exec(passed)
  runDefault(req.query.cmd3)
  util.run(req.query.cmd4)
  forward(req.query.cmd5)
}
",
    );
    let files = ["src/run.ts", "src/reexp.ts", "src/handler.ts"];
    let out = dir.run(&files, &[]);
    let diags = diagnostics(&out);
    // 同一 sink 位置（run.ts 的 exec/run 与 defaultRun）被多调用点触达时按 (rule,file,span) 去重：
    // run.ts 有 3 个 sink 位置（run.exec / defaultRun.exec / getInput 无 sink）；handler 本地 exec(cmd) 一个
    assert_eq!(diags.len(), 4, "diagnostics={diags:#?}");
    assert!(diags
        .iter()
        .all(|d| d["ruleId"] == "lintsight-engine/no-command-injection"));

    // wrapper sink：诊断落在 sink 文件，source 事件在调用方文件（PathEvent.file 仅跨文件出现）
    let wrapper = diags
        .iter()
        .find(|d| {
            d["file"] == "src/run.ts"
                && d["span"]["line"] == 3
                && d["pathEvents"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["node"] == "req.query")
        })
        .expect("wrapper sink cross-file diagnostic");
    let events = wrapper["pathEvents"].as_array().unwrap();
    assert_eq!(events[0]["kind"], "source");
    assert_eq!(events[0]["node"], "req.query");
    assert_eq!(events[0]["file"], "src/handler.ts");
    assert!(events.iter().any(|e| e["node"] == "call run"));
    let last = events.last().unwrap();
    assert_eq!(last["kind"], "sink");
    assert_eq!(last["node"], "child_process.exec");
    assert!(last.get("file").is_none(), "同 sink 文件事件省略 file");

    // helper 返回请求源 → 调用方本地 sink（source 事件来自 run.ts，诊断在 handler.ts）
    let returned = diags
        .iter()
        .find(|d| {
            d["file"] == "src/handler.ts"
                && d["pathEvents"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["node"] == "return getInput")
        })
        .expect("return-taint cross-file diagnostic");
    let revents = returned["pathEvents"].as_array().unwrap();
    assert_eq!(revents[0]["node"], "req.query");
    assert_eq!(revents[0]["file"], "src/run.ts");
    assert!(revents
        .iter()
        .any(|e| e["node"] == "return getInput" && e["file"] == "src/run.ts"));

    // passthrough：return event 在 run.ts（跨文件边界可读）
    let pass = diags
        .iter()
        .find(|d| {
            d["file"] == "src/handler.ts"
                && d["pathEvents"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["node"] == "return passthrough")
        })
        .expect("passthrough cross-file diagnostic");
    assert_eq!(
        pass["pathEvents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["node"] == "return passthrough")
            .unwrap()["file"],
        "src/run.ts"
    );

    // 两次运行输出逐字节一致（确定性）
    let out2 = dir.run(&files, &[]);
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out2.stdout).unwrap()
    );
}

#[test]
fn cross_file_multi_hop_and_path_traversal() {
    let dir = TempDir::new("multihop");
    dir.write(
        "src/sink.ts",
        "\
import fs from 'node:fs'
import { exec } from 'node:child_process'
export function readIt(p) { return fs.readFileSync(p) }
export function sink(x) { exec(x) }
",
    );
    dir.write(
        "src/wrap.ts",
        "\
import { sink } from './sink'
export function wrapper(x) { sink(x) }
",
    );
    dir.write(
        "src/handler.ts",
        "\
import fs from 'node:fs'
import { readIt } from './sink'
import { wrapper } from './wrap'
export function handler(req) {
  const files = fs.readdirSync('./data')
  readIt(files[0])
  wrapper(req.query.cmd)
}
",
    );
    let out = dir.run(&["src/sink.ts", "src/wrap.ts", "src/handler.ts"], &[]);
    let diags = diagnostics(&out);
    assert_eq!(diags.len(), 2, "diagnostics={diags:#?}");
    let path_diag = diags
        .iter()
        .find(|d| d["ruleId"] == "lintsight-engine/no-path-traversal")
        .expect("cross-file path traversal");
    assert_eq!(path_diag["file"], "src/sink.ts");
    let pevents = path_diag["pathEvents"].as_array().unwrap();
    assert_eq!(pevents[0]["node"], "fs.readdirSync");
    assert_eq!(pevents[0]["file"], "src/handler.ts");
    assert_eq!(pevents.last().unwrap()["node"], "fs.readFileSync");

    let cmd_diag = diags
        .iter()
        .find(|d| d["ruleId"] == "lintsight-engine/no-command-injection")
        .expect("multi-hop command injection");
    assert_eq!(cmd_diag["file"], "src/sink.ts");
    let cevents = cmd_diag["pathEvents"].as_array().unwrap();
    // 时序：source(caller) → call wrapper(caller) → call sink(wrap) → sink(sink)
    let nodes: Vec<&str> = cevents
        .iter()
        .map(|e| e["node"].as_str().unwrap())
        .collect();
    assert_eq!(
        nodes,
        vec![
            "req.query",
            "call wrapper",
            "call sink",
            "child_process.exec"
        ]
    );
    assert_eq!(cevents[0]["file"], "src/handler.ts");
    assert_eq!(cevents[1]["file"], "src/handler.ts");
    assert_eq!(cevents[2]["file"], "src/wrap.ts");
    assert!(cevents[3].get("file").is_none());
}

#[test]
fn export_star_resolution_checks_all_branches_and_export_existence() {
    let dir = TempDir::new("star");
    dir.write(
        "src/a.ts",
        "\
export function other(x) { return x }
",
    );
    dir.write(
        "src/b.ts",
        "\
import { exec } from 'node:child_process'
export function run(cmd) { exec(cmd) }
",
    );
    dir.write(
        "src/c.ts",
        "\
export * from './a'
export * from './b'
",
    );
    dir.write(
        "src/h.ts",
        "\
import { run, missing } from './c'
export function handler(req) {
  run(req.query.cmd)
  missing(req.query.other)
}
",
    );
    let out = dir.run(&["src/a.ts", "src/b.ts", "src/c.ts", "src/h.ts"], &[]);
    let diags = diagnostics(&out);
    assert_eq!(diags.len(), 1, "diagnostics={diags:#?}");
    let d = &diags[0];
    assert_eq!(d["ruleId"], "lintsight-engine/no-command-injection");
    assert_eq!(d["file"], "src/b.ts");
    let events = d["pathEvents"].as_array().unwrap();
    assert_eq!(events[0]["node"], "req.query");
    assert_eq!(events[0]["file"], "src/h.ts");
    assert_eq!(events.last().unwrap()["node"], "child_process.exec");
}

#[test]
fn cross_file_false_positive_guards() {
    let dir = TempDir::new("fp");
    dir.write(
        "src/util.ts",
        "\
import { exec } from 'node:child_process'
export function run(cmd) { exec(cmd) }
export function safe(x) { return parseInt(x) }
export function clean(x) { return 'safe' }
",
    );
    dir.write(
        "src/handler.ts",
        "\
import { exec } from 'node:child_process'
import { run, safe, clean } from './util'
import { missing } from './does-not-exist'
export function handler(req) {
  run('ls -la')
  exec(safe(req.query.cmd))
  exec(clean(req.query.cmd))
  const notTainted = String(123)
  run(notTainted)
  missing(req.query.cmd)
}
",
    );
    let out = dir.run(&["src/util.ts", "src/handler.ts"], &[]);
    let diags = diagnostics(&out);
    assert!(
        diags.is_empty(),
        "FP guards must not report cross-file diagnostics: {diags:#?}"
    );
}
