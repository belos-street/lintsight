# type-aware taint spike v0.1

> 日期：2026-12-29 · 基线：`main@dbdca34`（O1a 完成后、O1b 开发中） · 依赖：oxc crates `=0.150.0` / oxlint `1.83.0`
> 依据：[o1-analysis-depth.md](../upgrade/v1.0/o1-analysis-depth.md) §4、[tsgolint-spike3.md](./tsgolint-spike3.md)（oxlint `--type-aware` 实测）、`crates/lintsight-engine/src/protocol.rs`、`packages/lintsight-cli/src/{oxlint-bridge,pipeline}.ts`
> 结论：**保持铁律 3，不在 Rust 深度引擎内自实现或消费 tsgolint 类型事实；type-aware 规则继续走 oxlint `--type-aware`。**

## 1. 问题

O1b 过程内 taint 已升级为字段/属性敏感 + 局部函数摘要 + 框架模型，但仍是静态绑定/流敏感近似。
问题是：能否把 tsgolint 的类型事实喂给 Rust sidecar，用于：
- 区分 `req.body` 等 source 的对象字段类型/任何类型；
- 精确识别框架/ORM/响应对象类型（如 Express `Response`、`Pool`）；
- 判定 sanitizer（如自定义白名单校验器/类型收窄）是否成立；
- 降低动态分发/未知函数调用的误报。

## 2. 现状事实（代码核对）

| 事实 | 证据 |
| --- | --- |
| 引擎 sidecar 输入协议只有 `files` / `arch` / `tsPaths`（`protocol.rs::EngineInput`），**没有类型事实字段** | `crates/lintsight-engine/src/protocol.rs` |
| 类型感知由 Bun 侧编排：`typeAware: true` 时 oxlint spawn 追加 `--type-aware`，tsgolint 作为 `oxlint-tsgolint@7` 伴生进程运行 | `packages/lintsight-cli/src/oxlint-bridge.ts`、`pipeline.ts` |
| Rust 引擎依赖仅 oxc parser/semantic/CFG/cfg crates（`=0.150.0`）与 serde/rayon；**无 TypeScript 类型检查器**，oxc semantic 只做绑定/作用域/CFG，不做 type inference | `crates/lintsight-engine/Cargo.toml`、[oxc-crate-poc.md](./oxc-crate-poc.md) |
| tsgolint 每次冷起无跨进程缓存；实测开销 +23%~38%（dayjs +38% / zod +23%） | [tsgolint-spike3.md](./tsgolint-spike3.md) §2 |
| 铁律 3：**type-aware 规则不自实现**——`program` 级需求一律映射 oxlint `--type-aware`（tsgolint）规则集 | `AGENTS.md` 铁律 3 |

## 3. 备选方案评估

| 方案 | 描述 | 结论 | 否决/保留理由 |
| --- | --- | --- | --- |
| A. Rust 引擎内建/复刻 TS 类型推断 | 在引擎中引入 TS checker 或自写类型推导，供 taint 使用 | ❌ 否决 | 违反铁律 3（type-aware 不自实现）且引入第二个解析/类型体系；版本锁与维护成本高 |
| B. 让 tsgolint 导出类型事实给 Rust sidecar | 新增协议（如 `typeFacts` JSON/paths），由 tsgolint/oxlint 提供，引擎消费 | ⏸ 本期不采纳 | 当前 oxlint/tsgolint 无稳定类型事实导出契约；需跨进程协议设计、序列化成本、缓存与 fail-open 语义，超出 O1b 范围；若未来确有高价值需求，应单独立项并先过铁律/协议评审 |
| C. 引擎侧启发式补类型 | 用命名/字面量/局部赋值近似类型（如判断 `req: Request` 注解、`parseInt` 等） | ✅ 保留（已做） | O1b 已用 `ParamDecl` 类型注解头（`Request/Response/Context`）做框架角色，属于**局部语法事实**，不做类型推断；其余保持保守 |
| D. type-aware 规则全部走 oxlint `--type-aware` | 如 `no-misused-promises`、类型相关安全规则通过 `.oxlintrc` 规则键启用，失败自动降级纯 M1 | ✅ 定案 | 已有 spike ③ 实证 + 缓存环境指纹（tsconfig + tsgolint 版本） |

## 4. 决策与边界

1. **不把 tsgolint 类型事实接入 Rust taint 引擎**（不新增协议字段、不改 `EngineInput`、不新依赖）；O1b 的字段敏感/局部函数/框架模型基于 AST 语义、绑定与流近似，保持确定性/fail-open。
2. **type-aware 需求映射到 oxlint `--type-aware`**：`typeAware` 配置与 `typescript/*` 规则集是唯一 type-aware 通道；tsgolint 缺失自动降级并提示（现状保持）。
3. **关闭该方向**：`docs/upgrade/v1.0/o1-analysis-depth.md` O1b type-aware taint spike 条目按本报告结论关闭；若未来重新开启（例如需要类型收窄的白名单/字段敏感），需单独设计：
   - 先定义稳定、可选的类型事实协议与 fail-open 降级路径；
   - 过铁律 3 评审（不自实现 type-aware 规则）与缓存指纹（tsconfig/tsgolint 版本）；
   - 用字段敏感/FP/Recall 语料证明收益大于协议与序列化成本。
4. **已知收益上限**：类型信息可以改善动态/第三方类型下的字段/接收者判定，但 O1b 通过字段敏感/局部函数/框架角色已覆盖主要静态形态；不将 type-aware 作为 O1c 调用图的前置条件（O1c 先按绑定级静态调用图做保守推导）。

## 5. 验证

- `bun run test` / `cargo test` / `bun run corpus:check` 全绿（无协议/引擎依赖变更）。
- `crates/lintsight-engine/src/protocol.rs` 字段核对：仍为 `files/arch/tsPaths`，无类型事实字段。
- 现有 `typeAware` 路径未改：`packages/lintsight-cli/src/{oxlint-bridge,pipeline}.ts` 的 `--type-aware` 编排与降级测试维持通过。
