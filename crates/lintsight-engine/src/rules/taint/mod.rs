//! taint 规则登记：每条规则一文件（TaintTables + EngineRule 实现）。
//! 表交叠校验在登记期统一执行（validate_tables），失败即启动 panic。

use crate::taint::TaintTables;

mod command_injection;
mod no_code_injection;
mod no_html_injection;
mod open_redirect;
mod path_traversal;
mod prototype_pollution;
mod ssrf;

pub(crate) use command_injection::{NoCommandInjection, COMMAND_INJECTION_TABLES};
pub(crate) use no_code_injection::{NoCodeInjection, NO_CODE_INJECTION_TABLES};
pub(crate) use no_html_injection::{NoHtmlInjection, NO_HTML_INJECTION_TABLES};
pub(crate) use open_redirect::{NoOpenRedirect, OPEN_REDIRECT_TABLES};
pub(crate) use path_traversal::{NoPathTraversal, PATH_TRAVERSAL_TABLES};
pub(crate) use prototype_pollution::{NoPrototypePollutionMerge, PROTO_POLLUTION_TABLES};
pub(crate) use ssrf::{NoSsrf, SSRF_TABLES};

pub(crate) fn validate_tables() {
    PATH_TRAVERSAL_TABLES
        .validate()
        .expect("no-path-traversal 函数表交叠");
    COMMAND_INJECTION_TABLES
        .validate()
        .expect("no-command-injection 函数表交叠");
    SSRF_TABLES.validate().expect("no-ssrf 函数表交叠");
    PROTO_POLLUTION_TABLES
        .validate()
        .expect("no-prototype-pollution-merge 函数表交叠");
    OPEN_REDIRECT_TABLES
        .validate()
        .expect("no-open-redirect 函数表交叠");
    NO_HTML_INJECTION_TABLES
        .validate()
        .expect("no-html-injection 函数表交叠");
    NO_CODE_INJECTION_TABLES
        .validate()
        .expect("no-code-injection 函数表交叠");
}

/// O1c 跨文件诊断规则参数（复用规则表与文案，不改变规则注册面）
pub(crate) struct InterprocRule {
    pub rule_id: &'static str,
    pub severity: &'static str,
    pub tables: &'static TaintTables,
    pub message: fn(&crate::taint::SinkHit) -> String,
}

fn path_traversal_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted filename from {}.{} reaches {}.{} without sanitization; validate against an allowlist or wrap with path.basename. (no-path-traversal)",
        PATH_TRAVERSAL_TABLES.sources[0].0,
        PATH_TRAVERSAL_TABLES.sources[0].1,
        hit.func.0,
        hit.func.1,
    )
}

fn command_injection_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted input from {} reaches {}.{} without validation; use an allowlist or execFile with argument arrays. (no-command-injection)",
        hit.events
            .first()
            .map(|e| e.node.as_str())
            .unwrap_or("request input"),
        hit.func.0,
        hit.func.1,
    )
}

fn ssrf_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted input from {} reaches {}.{} without validation; validate the URL against a host allowlist (SSRF can reach internal networks). (no-ssrf)",
        hit.events
            .first()
            .map(|e| e.node.as_str())
            .unwrap_or("request input"),
        hit.func.0,
        hit.func.1,
    )
}

fn proto_pollution_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted input from {} reaches {}.{} as a merge source; attacker-controlled `__proto__`/`constructor` keys can pollute the prototype chain. Freeze the target or copy only allowlisted keys. (no-prototype-pollution-merge)",
        hit.events
            .first()
            .map(|e| e.node.as_str())
            .unwrap_or("request input"),
        hit.func.0,
        hit.func.1,
    )
}

fn open_redirect_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted input from {} reaches {}.{} without exact-match validation; open redirect enables phishing—allowlist with === on the full URL (substring/includes matching is bypassable). (no-open-redirect)",
        hit.events
            .first()
            .map(|e| e.node.as_str())
            .unwrap_or("request input"),
        hit.func.0,
        hit.func.1,
    )
}

fn html_injection_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted input from {} reaches {}.{} without HTML sanitization; render as text or sanitize HTML. (no-html-injection)",
        hit.events
            .first()
            .map(|e| e.node.as_str())
            .unwrap_or("request input"),
        hit.func.0,
        hit.func.1,
    )
}

fn code_injection_message(hit: &crate::taint::SinkHit) -> String {
    format!(
        "Untrusted input from {} reaches {}.{} dynamic code execution; avoid eval/Function/vm or pass only static code. (no-code-injection)",
        hit.events
            .first()
            .map(|e| e.node.as_str())
            .unwrap_or("request input"),
        hit.func.0,
        hit.func.1,
    )
}

pub(crate) fn interproc_rules() -> Vec<InterprocRule> {
    vec![
        InterprocRule {
            rule_id: "lintsight-engine/no-path-traversal",
            severity: "error",
            tables: &PATH_TRAVERSAL_TABLES,
            message: path_traversal_message,
        },
        InterprocRule {
            rule_id: "lintsight-engine/no-command-injection",
            severity: "error",
            tables: &COMMAND_INJECTION_TABLES,
            message: command_injection_message,
        },
        InterprocRule {
            rule_id: "lintsight-engine/no-ssrf",
            severity: "error",
            tables: &SSRF_TABLES,
            message: ssrf_message,
        },
        InterprocRule {
            rule_id: "lintsight-engine/no-prototype-pollution-merge",
            severity: "error",
            tables: &PROTO_POLLUTION_TABLES,
            message: proto_pollution_message,
        },
        InterprocRule {
            rule_id: "lintsight-engine/no-open-redirect",
            severity: "warning",
            tables: &OPEN_REDIRECT_TABLES,
            message: open_redirect_message,
        },
        InterprocRule {
            rule_id: "lintsight-engine/no-html-injection",
            severity: "error",
            tables: &NO_HTML_INJECTION_TABLES,
            message: html_injection_message,
        },
        InterprocRule {
            rule_id: "lintsight-engine/no-code-injection",
            severity: "error",
            tables: &NO_CODE_INJECTION_TABLES,
            message: code_injection_message,
        },
    ]
}
