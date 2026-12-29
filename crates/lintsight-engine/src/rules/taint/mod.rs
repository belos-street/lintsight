//! taint 规则登记：每条规则一文件（TaintTables + EngineRule 实现）。
//! 表交叠校验在登记期统一执行（validate_tables），失败即启动 panic。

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
