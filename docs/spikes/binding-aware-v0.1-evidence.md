# O1-M0 绑定感知 spike 证据附件 v0.1

> 对应报告：[binding-aware-v0.1.md](./binding-aware-v0.1.md)
> 日期：2026-12-29 · 基线：`main@6683f92` · oxc crates `=0.150.0`
> 说明：O1-M0 原型在仓库**外**的临时 crate 编译运行（未提交二进制/生产代码）；以下 §2–§4 为当时实际运行输入、预期结果与捕获输出，保留作历史证据。**O1a 已落地，正式可复跑契约以仓库内 Rust 测试为准**：
> - 绑定表/模块归一/参数提取：`crates/lintsight-engine/src/context/bindings.rs`（`mod tests`）
> - 绑定感知行为契约：`crates/lintsight-engine/src/rules/tests.rs`（"O1a 绑定感知解析" 段）与 `crates/lintsight-engine/src/context.rs`
> - 语料/召回：`bun run corpus:check` / `bun run corpus:recall`
>
> O1-M0 原型脚本为当时仓库外一次性产物（`<corpus-diff.ts>` / `<spike-matrix.ts>` 未入库），28 个合成用例的输入/预期/实际结果已在 §4 完整记录；O1a 正式测试覆盖 §4.1 全部场景并扩展至 §5.2 的 37 项契约矩阵。

## 1. 复跑命令

当前仓库内（O1a 已落地，可完整复跑）：

```bash
bun run test
cargo test --manifest-path crates/lintsight-engine/Cargo.toml
cargo clippy --manifest-path crates/lintsight-engine/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path crates/lintsight-engine/Cargo.toml -- --check
bun run lint
bun run format:check
bun run corpus:check
bun run corpus:recall
bun run bench
```

历史原型流程（仅供理解 §3–§4 数据来源，脚本未入库）：临时副本编译 `lintsight-engine` → 用同一 Bun pipeline 冷扫 `corpus/repos` 并做 `buildDigest`/`diffDigest`（strict 与 `LS_BINDING_FALLBACK=unresolved` 各一次）→ `corpus:recall` → 28 个合成 `.ts` 经引擎 JSONL 输出按 file 归集 ruleId 对照预期。

## 2. 基线实测输出（仓库内）

```text
$ bun run test
186 pass
0 fail
820 expect() calls
Ran 186 tests across 22 files.

$ cargo test --manifest-path crates/lintsight-engine/Cargo.toml
test result: ok. 54 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out

$ bun run corpus:check
corpus scan: 5586 file(s), 3453 diagnostic(s)
corpus: 双报率 = 0 ✓
corpus: 基线一致 ✓

$ bun run corpus:recall
总挑战 111 · recalled 17 · pending-human 9 · no-static-anchor 85
扫描 599 文件 / 全量诊断 615 条
```

lint / format / clippy / fmt 均通过（见报告 §1.1）。

## 3. 语料对比捕获输出（冷扫 `cache: false`）

### 3.1 strict binding-aware（策略 A）

```text
total 3452 doubleReports 0
unchanged false
byRuleDelta {
  "lintsight-engine/no-prototype-pollution-merge": -1
}
new 0 gone 1
gone fingerprint: 3ecc8444cb39c9efc55fead7ed4d075a955571b12f7c6976c7b9f790550efcde
```

`corpus:recall`（同一 strict 二进制）：

```text
总挑战 111 · recalled 17 · pending-human 9 · no-static-anchor 85
扫描 599 文件 / 全量诊断 615 条
```

### 3.2 unresolved-fallback（策略 B）

```text
total 3452 doubleReports 0
unchanged false
byRuleDelta {
  "lintsight-engine/no-prototype-pollution-merge": -1
}
new 0 gone 1
gone fingerprint: 3ecc8444cb39c9efc55fead7ed4d075a955571b12f7c6976c7b9f790550efcde
```

`corpus:recall`（B 同口径）：

```text
总挑战 111 · recalled 17 · pending-human 9 · no-static-anchor 85
```

### 3.3 唯一消失诊断（逐条归因）

- 文件：`corpus/repos/ghost/ghost/core/test/e2e-api/admin/posts.test.js`
- 位置：L642:32（offset 24686，length 31）
- 规则：`lintsight-engine/no-prototype-pollution-merge`
- 原证据链：`source:body.posts@638:36 -> sink:Object.assign@642:32`
- 源码：`const {body} = await agent.post(...).body({posts:[postData]})...` 后 `Object.assign({}, body.posts)`
- 归因：`body` 由 `VariableDeclarator` 局部对象解构产生，不是函数参数/请求参数；旧 `REQUEST_SCOPE_NAMES` 按短名回退误判为请求源。strict 绑定感知后删除，属 FP 消除。

### 3.4 保留的 7 条 taint 诊断（strict）

| 规则 | 位置 | 绑定形态 |
| --- | --- | --- |
| `no-path-traversal` | `dayjs/test/locale/keys.test.js:17` | ESM default `fs`/`path` |
| `no-open-redirect` | `express/test/res.location.js:194` | `function(req,res)` 参数 |
| `no-path-traversal` | `juice-shop/Gruntfile.js:76` | 函数内 `require('node:fs')` |
| `no-ssrf` | `juice-shop/routes/profileImageUrlUpload.ts:24` | ESM default `fs`、`req: Request`、全局 `fetch` |
| `no-open-redirect` | `juice-shop/routes/redirect.ts:19` | 解构参数 `({query}, res)` |
| `no-path-traversal` | `juice-shop/routes/vulnCodeFixes.ts:29` | ESM default `fs` |
| `no-open-redirect` | `nodegoat/app/routes/index.js:72` | 回调 `function(req,res,next)` |

## 4. 合成用例（28 项）输入与预期/结果

### 4.1 输入定义

每个用例写成独立 `.ts` 文件，由原型引擎按 `{"files":[...]}` 批量扫描，按 `file` 归集 diagnostic ruleId；预期列为应命中的规则（`[]` = 不报）。用例 01 的 `exec` 自定义函数、用例 15 的局部 `req`、用例 17 的局部 `res`、用例 18 的遮蔽 `fetch` 均为 FP 防护；19/20/21/28 为绑定边界负例；25 的 `require('node:axios')` 按设计应归 `Unsupported` 不命中包表。

```text
01-custom-exec-no-hit:
  function exec(x: string) { return x }
  export function h(req: any) { exec(req.query.cmd) }
  expect: []

02-named-child-process-alias-hit:
  import { exec as run } from 'node:child_process'
  export function h(req: any) { run(req.query.cmd) }
  expect: [no-command-injection]

03-namespace-fs-alias-hit:
  import * as fsx from 'node:fs'
  const files = fsx.readdirSync('.')
  fsx.writeFileSync(files[0], 'x')
  expect: [no-path-traversal]

04-require-destructured-alias-hit:
  const { readdirSync: rd, readFileSync: rf } = require('fs')
  const files = rd('.')
  rf(files[0])
  expect: [no-path-traversal]

05-require-fs-inside-fn-hit:
  export function f() {
    const fs = require('node:fs')
    const files = fs.readdirSync('.')
    fs.readFileSync(files[0])
  }
  expect: [no-path-traversal]

06-require-cp-hit:
  const cp = require('node:child_process')
  export function h(req: any) { cp.exec(req.query.cmd) }
  expect: [no-command-injection]

07-local-relative-fs-no-hit:
  import fs from './fs'
  const files = fs.readdirSync('.')
  fs.readFileSync(files[0])
  expect: []

08-unknown-package-fs-extra-no-hit:
  import fake from 'fs-extra'
  fake.readFileSync('./x')
  expect: []

09-dynamic-fs-binding-no-hit:
  const fs = getFs()
  fs.readFileSync('./x')
  expect: []

10-dynamic-require-no-hit:
  const fs = require(getFs())
  fs.readFileSync('./x')
  expect: []

11-named-path-and-fs-chain-hit:
  import { readdirSync, writeFileSync } from 'node:fs'
  import { join as pjoin, basename as bn } from 'node:path'
  const files = readdirSync('.')
  writeFileSync(pjoin('.', bn(files[0])), 'x')
  expect: []

12-named-fs-source-and-sink-hit:
  import { readdirSync, readFileSync } from 'node:fs'
  const files = readdirSync('.')
  readFileSync(files[0])
  expect: [no-path-traversal]

13-type-only-import-no-hit:
  import type { readFileSync } from 'node:fs'
  const x: any = readFileSync
  export { x }
  expect: []

14-named-source-alias-hit:
  import { readdirSync as rd } from 'node:fs'
  import fs from 'node:fs'
  const files = rd('.')
  fs.readFileSync(files[0])
  expect: [no-path-traversal]

15-local-req-object-no-hit:
  import { exec } from 'node:child_process'
  const req = { query: { cmd: 'ls' } }
  exec(req.query.cmd)
  expect: []

16-foo-req-query-no-source-hit:
  export function h(foo: any) { return fetch(foo.req.query.target) }
  expect: []

17-req-param-global-fetch-hit:
  export function h(req: any) { return fetch(req.query.target) }
  expect: [no-ssrf]

18-shadowed-fetch-no-hit:
  export function h(req: any) {
    const fetch = (x: any) => x
    return fetch(req.query.target)
  }
  expect: []

19-destructured-param-res-redirect-hit:
  export function f() {
    return ({ query }: any, res: any) => { res.redirect(query.to) }
  }
  expect: [no-open-redirect]

20-local-res-redirect-no-hit:
  const res = { redirect: (x: any) => x }
  export function h(req: any) { res.redirect(req.query.to) }
  expect: []

21-ctx-param-source-hit:
  export function h(ctx: any) { return fetch(ctx.query.url) }
  expect: [no-ssrf]

22-hono-context-c-source-hit:
  import { execSync } from 'node:child_process'
  export function h(c: any) { const cmd = c.req.query('cmd'); execSync('git ' + cmd) }
  expect: [no-command-injection]

23-require-destructured-cp-alias-hit:
  const { exec: run } = require('node:child_process')
  export function h(req: any) { run(req.query.cmd) }
  expect: [no-command-injection]

24-axios-default-member-hit:
  import axios from 'axios'
  export async function h(req: any) { return axios.get(req.query.url) }
  expect: [no-ssrf]

25-require-axios-options-hit:
  const ax = require('node:axios')
  export async function h(req: any) { return ax({ url: req.body.target }) }
  expect: []

26-axios-named-import-hit:
  import { get as axGet } from 'axios'
  export async function h(req: any) { return axGet(req.query.url) }
  expect: [no-ssrf]

27-lodash-named-merge-hit:
  import { merge as m } from 'lodash'
  export function h(req: any) { return m({}, req.body) }
  expect: [no-prototype-pollution-merge]

28-unbound-fs-no-hit:
  const files = fs.readdirSync('.')
  fs.readFileSync(files[0])
  expect: []
```

> 说明：用例 25 早期原型曾把 `node:` 前缀无条件剥除而误命中 `axios` 包表；修正为「`node:` 仅内置清单有效，其余归 `Unsupported`」后通过（与报告 §4.2 一致）。

### 4.2 实际运行结果（strict，捕获输出）

```text
PASS 01-custom-exec-no-hit expected=[] got=[]
PASS 02-named-child-process-alias-hit expected=["lintsight-engine/no-command-injection"] got=["lintsight-engine/no-command-injection"]
PASS 03-namespace-fs-alias-hit expected=["lintsight-engine/no-path-traversal"] got=["lintsight-engine/no-path-traversal"]
PASS 04-require-destructured-alias-hit expected=["lintsight-engine/no-path-traversal"] got=["lintsight-engine/no-path-traversal"]
PASS 05-require-fs-inside-fn-hit expected=["lintsight-engine/no-path-traversal"] got=["lintsight-engine/no-path-traversal"]
PASS 06-require-cp-hit expected=["lintsight-engine/no-command-injection"] got=["lintsight-engine/no-command-injection"]
PASS 07-local-relative-fs-no-hit expected=[] got=[]
PASS 08-unknown-package-fs-extra-no-hit expected=[] got=[]
PASS 09-dynamic-fs-binding-no-hit expected=[] got=[]
PASS 10-dynamic-require-no-hit expected=[] got=[]
PASS 11-named-path-and-fs-chain-hit expected=[] got=[]
PASS 12-named-fs-source-and-sink-hit expected=["lintsight-engine/no-path-traversal"] got=["lintsight-engine/no-path-traversal"]
PASS 13-type-only-import-no-hit expected=[] got=[]
PASS 14-named-source-alias-hit expected=["lintsight-engine/no-path-traversal"] got=["lintsight-engine/no-path-traversal"]
PASS 15-local-req-object-no-hit expected=[] got=[]
PASS 16-foo-req-query-no-source-hit expected=[] got=[]
PASS 17-req-param-global-fetch-hit expected=["lintsight-engine/no-ssrf"] got=["lintsight-engine/no-ssrf"]
PASS 18-shadowed-fetch-no-hit expected=[] got=[]
PASS 19-destructured-param-res-redirect-hit expected=["lintsight-engine/no-open-redirect"] got=["lintsight-engine/no-open-redirect"]
PASS 20-local-res-redirect-no-hit expected=[] got=[]
PASS 21-ctx-param-source-hit expected=["lintsight-engine/no-ssrf"] got=["lintsight-engine/no-ssrf"]
PASS 22-hono-context-c-source-hit expected=["lintsight-engine/no-command-injection"] got=["lintsight-engine/no-command-injection"]
PASS 23-require-destructured-cp-alias-hit expected=["lintsight-engine/no-command-injection"] got=["lintsight-engine/no-command-injection"]
PASS 24-axios-default-member-hit expected=["lintsight-engine/no-ssrf"] got=["lintsight-engine/no-ssrf"]
PASS 25-require-axios-options-hit expected=[] got=[]
PASS 26-axios-named-import-hit expected=["lintsight-engine/no-ssrf"] got=["lintsight-engine/no-ssrf"]
PASS 27-lodash-named-merge-hit expected=["lintsight-engine/no-prototype-pollution-merge"] got=["lintsight-engine/no-prototype-pollution-merge"]
PASS 28-unbound-fs-no-hit expected=[] got=[]

28/28 passed
```

### 4.3 策略 B（unresolved-fallback）的合成差异（策略定义）

- 用例 28（无 import 的 `fs.readdirSync → fs.readFileSync`）：A strict 不报；B 按定义对完全未绑定的名字回退名字匹配，会命中 `no-path-traversal`（误报风险示例）。
- 用例 16（`foo.req.query` 根 `foo` 未解析）：A strict 不报；B 若对未解析根回退旧链段对名字匹配，会重新命中 `no-ssrf`。
- 结论：B 在当前语料没有召回收益，却会在未绑定/非请求对象上恢复误报；O1a 不实现 B，也不引入 `FallbackPolicy` 枚举。

## 5. O1a 实施后复核（2026-12-29）

- `cargo test --manifest-path crates/lintsight-engine/Cargo.toml`：**77 passed / 0 failed**（原 54 + 新增 23：18 行为 + 5 context）。
- `bun run test`：**186 pass / 0 fail**；`bun run lint` / `bun run format:check` / `cargo clippy --all-targets -- -D warnings` / `cargo fmt -- --check` 通过。
- `bun run corpus:check`（保存前）：`5586 file(s), 3452 diagnostic(s)`，双报 0，漂移 `lintsight-engine/no-prototype-pollution-merge: -1`，`new=0 gone=1`。
- `bun run corpus:check -- --save`：`baseline saved（3452 diagnostics, 3452 fingerprints）`；复跑 `corpus: 基线一致 ✓`。
- `bun run corpus:recall`：`recalled 17 / pending-human 9 / no-static-anchor 85`，juice-shop `599 文件 / 615 条诊断`。
- 实际 taint 诊断复核：7 条（dayjs keys / express res.location / juice Gruntfile / juice profileImageUrlUpload / juice redirect / juice vulnCodeFixes / nodegoat routes-index），span/message/pathEvents 与基线逐字节一致；ghost `body.posts` 1 条消失。
- 性能复核（同机同 `.bench-corpus`，临时目录编译旧 HEAD release 对照）：引擎直测 old 10.9ms ±1.8 / new 11.1ms ±1.0（hyperfine 20 runs，new/old≈1.02x，噪声内；复测 30 runs old 11.6ms ±1.4 / new 12.6ms ±5.3 含 outlier）；CLI old 239.9ms ±14.5 / new 225.4ms ±4.9（10 runs）。原 `bench-baseline.json`（207ms / 8ms，commit 5136929，2026-10-05）为旧 commit/机器口径；确认 old/new 无真实回退后已执行 `bun run bench -- --save` 重建基线（CLI 242ms / engine 13ms，commit 6683f92，2026-12-29），随后 `bun run bench` 通过（CLI Δ10.9% / engine Δ-17.7%）。
