//! O5 2.3 Rust 引擎边界输入集成测试：通过真实二进制验证 CLI 参数错误
//! （exit 2 + stderr 可读）、异常/非 UTF-8 文件跳过不 panic、深度/长行边界，
//! 以及超大/重复 `files` 数组的确定性输出。

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "lintsight-engine-robust-{tag}-{}-{nanos}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_lintsight-engine")
}

fn run_engine(args: &[String], stdin: &[u8]) -> Output {
    let mut child = Command::new(bin())
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn lintsight-engine");
    if let Some(mut pipe) = child.stdin.take() {
        // 子进程可能因参数错误提前退出（broken pipe 可忽略），随后由 wait 拿状态/stderr
        let _ = pipe.write_all(stdin);
    }
    child.wait_with_output().expect("wait lintsight-engine")
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn files_input(files: &[&str]) -> Vec<u8> {
    serde_json::json!({
        "files": files,
        "arch": null,
        "tsPaths": null
    })
    .to_string()
    .into_bytes()
}

fn stderr_text(out: &Output) -> String {
    String::from_utf8_lossy(&out.stderr).into_owned()
}

fn summary_files(out: &Output) -> usize {
    let stdout = String::from_utf8(out.stdout.clone()).expect("stdout utf8");
    for line in stdout.lines().rev() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            if v.get("type").and_then(|t| t.as_str()) == Some("summary") {
                return v
                    .get("files")
                    .and_then(|f| f.as_u64())
                    .expect("summary.files") as usize;
            }
        }
    }
    panic!("missing summary record in stdout: {stdout:?}");
}

#[test]
fn bad_cli_args_exit_2_with_readable_stderr() {
    let dir = TempDir::new("args");
    let root = dir.path.to_string_lossy().into_owned();
    let valid_stdin = br#"{"files":[]}"#;

    // stdin 空 / 截断 JSON
    for (name, stdin) in [
        ("empty-stdin", &b""[..]),
        ("truncated-stdin", &b"{\"files\": ["[..]),
    ] {
        let out = run_engine(&args(&["--root", &root]), stdin);
        assert_eq!(out.status.code(), Some(2), "{name}");
        assert!(
            stderr_text(&out).contains("stdin JSON parse failed"),
            "{name} stderr={}",
            stderr_text(&out)
        );
    }

    // --concurrency 非法（缺失/0/非数字）
    for bad in [
        vec!["--root", root.as_str(), "--concurrency"],
        vec!["--root", root.as_str(), "--concurrency", "0"],
        vec!["--root", root.as_str(), "--concurrency", "abc"],
    ] {
        let out = run_engine(&args(&bad), valid_stdin);
        assert_eq!(out.status.code(), Some(2), "args={bad:?}");
        assert!(
            stderr_text(&out).contains("--concurrency"),
            "args={bad:?} stderr={}",
            stderr_text(&out)
        );
    }

    // --root 缺值 / 不存在目录
    let missing_value = run_engine(&args(&["--root"]), valid_stdin);
    assert_eq!(missing_value.status.code(), Some(2));
    assert!(stderr_text(&missing_value).contains("--root requires a directory"));

    let missing_dir = dir.path.join("does-not-exist");
    let out = run_engine(
        &args(&["--root", &missing_dir.to_string_lossy()]),
        valid_stdin,
    );
    assert_eq!(out.status.code(), Some(2));
    assert!(
        stderr_text(&out).contains("--root is not an existing directory"),
        "stderr={}",
        stderr_text(&out)
    );
}

#[test]
fn malformed_and_unicode_edge_files_skip_or_survive_without_panic() {
    let dir = TempDir::new("files");
    let root = &dir.path;

    fs::write(root.join("empty.ts"), "").unwrap();
    fs::write(root.join("comments.ts"), "// only comment\n/* block */\n").unwrap();
    fs::write(
        root.join("long.ts"),
        format!("const s = '{}'\n", "a".repeat(100_000)),
    )
    .unwrap();
    let depth = 200;
    let deep = format!(
        "const x = {}1{};\nconst y = {}1{};\nconst z = {}1{};\n",
        "(".repeat(depth),
        ")".repeat(depth),
        "[".repeat(depth),
        "]".repeat(depth),
        "a ? 1 : (".repeat(depth),
        ")".repeat(depth),
    );
    fs::write(root.join("deep.ts"), deep).unwrap();
    fs::write(
        root.join("broken.ts"),
        "function {{{ const = ; @@@\nexport default (\n",
    )
    .unwrap();
    // 非法 UTF-8：read_to_string 失败 → 跳过，不计入 scanned，不 panic
    fs::write(root.join("nonutf8.ts"), [0xff, 0xfe, 0x7b, 0x00]).unwrap();
    fs::write(root.join("eval.ts"), "eval('1+1')\n").unwrap();

    let files = [
        "empty.ts",
        "comments.ts",
        "long.ts",
        "deep.ts",
        "broken.ts",
        "nonutf8.ts",
        "eval.ts",
    ];
    let stdin = files_input(&files);
    let out = run_engine(
        &args(&["--root", &root.to_string_lossy(), "--concurrency", "2"]),
        &stdin,
    );
    assert!(
        out.status.success(),
        "engine failed: status={:?} stderr={}",
        out.status.code(),
        stderr_text(&out)
    );
    // 7 个文件里 nonutf8.ts 读入失败被跳过 → 6 个成功分析
    assert_eq!(summary_files(&out), 6);
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        stdout.contains("lintsight-engine/no-eval"),
        "eval.ts 应命中 no-eval，输出={stdout}"
    );
    // 重复运行结果确定
    let out2 = run_engine(
        &args(&["--root", &root.to_string_lossy(), "--concurrency", "2"]),
        &stdin,
    );
    assert!(out2.status.success());
    assert_eq!(stdout, String::from_utf8(out2.stdout).unwrap());
}

#[cfg(unix)]
#[test]
fn unreadable_file_is_skipped_without_panic() {
    use std::os::unix::fs::PermissionsExt;

    let dir = TempDir::new("perm");
    let root = &dir.path;
    let secret = root.join("secret.ts");
    fs::write(&secret, "eval('1+1')\n").unwrap();
    fs::write(root.join("ok.ts"), "const ok = 1\n").unwrap();
    fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();

    // root 用户可能仍可读（chmod 000 不生效）——按实际可读性断言 scanned 数
    let readable = fs::read_to_string(&secret).is_ok();
    let out = run_engine(
        &args(&["--root", &root.to_string_lossy()]),
        &files_input(&["secret.ts", "ok.ts"]),
    );
    let _ = fs::set_permissions(&secret, fs::Permissions::from_mode(0o644));
    assert!(
        out.status.success(),
        "engine failed: {:?} stderr={}",
        out.status.code(),
        stderr_text(&out)
    );
    assert_eq!(summary_files(&out), if readable { 2 } else { 1 });
}

#[test]
fn version_flag_prints_engine_version() {
    let out = Command::new(bin())
        .arg("--version")
        .output()
        .expect("run --version");
    assert!(out.status.success());
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        stdout.trim().starts_with("lintsight-engine "),
        "stdout={stdout:?}"
    );
}

#[test]
fn huge_duplicate_files_array_is_deterministic() {
    let dir = TempDir::new("dups");
    let root = &dir.path;
    fs::write(root.join("a.ts"), "eval('1+1')\n").unwrap();
    fs::write(root.join("b.ts"), "const b = 1\n").unwrap();

    let entries: Vec<&str> = (0..100)
        .map(|i| if i % 2 == 0 { "a.ts" } else { "b.ts" })
        .collect();
    let stdin = files_input(&entries);
    let args_root = args(&["--root", &root.to_string_lossy()]);
    let out1 = run_engine(&args_root, &stdin);
    let out2 = run_engine(&args_root, &stdin);
    assert!(
        out1.status.success(),
        "engine failed: {:?} stderr={}",
        out1.status.code(),
        stderr_text(&out1)
    );
    assert!(out2.status.success());
    assert_eq!(summary_files(&out1), 100);
    assert_eq!(
        String::from_utf8(out1.stdout.clone()).unwrap(),
        String::from_utf8(out2.stdout).unwrap()
    );
    // 50 个 a.ts 各产出 1 条 no-eval（重复路径不崩溃、结果确定）
    let stdout = String::from_utf8(out1.stdout).unwrap();
    let diags = stdout
        .lines()
        .filter(|l| l.contains("\"type\":\"diagnostic\""))
        .count();
    assert_eq!(diags, 50);
}
