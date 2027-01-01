/**
 * 规则注册表 v0（design-m1 §4.6）：登记四元组 + confidence + 元数据，双报消解的前置。
 * confidence 为平台侧账目（T1.19 试用误报标注的反哺载体），与规则 meta.confidence
 * 由 test/registry.test.ts 一致性校验联动。
 * description/defaultSeverity（M3）：SARIF rules[] 元数据源，JS 条目与插件 meta
 * 逐字一致（test/registry.test.ts 校验），供平台侧规则面展示。
 * CI 校验见 test/registry.test.ts——新增规则必须同步登记，漏登记测试即红。
 */

import type { Owner } from './index'

export type DetectionLayer = 'syntax' | 'local' | 'taint'
export type RegistryStatus = 'active' | 'retired'
export type Confidence = 'high' | 'medium' | 'low'
export type DefaultSeverity = 'error' | 'warning'

export interface RegistryEntry {
  ruleId: string
  owner: Owner
  detection: DetectionLayer
  status: RegistryStatus
  /** 平台侧置信账目，与 meta.confidence 联动校验；试用误报证据反哺调整 */
  confidence: Confidence
  /** 一句话规则说明（SARIF shortDescription）；JS 条目 = 插件 meta.docs.description */
  description: string
  /** 详细说明（SARIF fullDescription；缺省回退 description） */
  rationale?: string
  /** 规则标签（SARIF properties.tags；如 CWE-22 / security） */
  tags?: string[]
  /** 缺省严重级（SARIF defaultConfiguration.level）；JS 条目 = 插件 meta.severity */
  defaultSeverity: DefaultSeverity
  /** M2 双报消解（design-m2 §4.4）：本规则（engine 数据流版）命中时，
   * 同文件同行被列出的规则诊断在合并层抑制（支持 engine→JS 语法版与 engine→engine）。
   * 仅 owner=lintsight-engine 条目使用；目标必须是在册 lintsight-js / lintsight-engine 规则。 */
  supersedes?: string[]
}

export const registry: RegistryEntry[] = [
  {
    ruleId: 'lintsight/no-empty-catch',
    rationale:
      '空 catch 会静默吞掉错误，掩盖线上故障的根因；应处理、记录或重新抛出。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止空的 catch 块',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-async-array-method',
    rationale:
      '数组方法不感知 Promise，async 回调返回的 Promise 被静默丢弃：forEach 的异常不会冒泡、map 的结果不是数据而是 Promise 数组、reduce 的聚合值是 Promise。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止向 forEach/map/filter/reduce 等数组方法传入 async 回调',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-floating-promise',
    rationale:
      '未被接住的 Promise 一旦 reject 就是 unhandled rejection，线上表现为静默失败；M2 将由 typescript/no-floating-promises（type-aware）接管。',
    owner: 'lintsight-js',
    detection: 'local',
    status: 'active',
    confidence: 'medium',
    description:
      '禁止产生未处理的 Promise（表达式语句中的 Promise 值未 await / void / return）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-swallowed-promise-error',
    rationale:
      '吞错是故障排查的第一障碍；至少应记录、上报、回退恢复或原样/包装抛出。与 no-unused-vars(caughtErrors) 分工：内置只管「未使用变量」，本条语义是「吞错」（未引用且无任何处理动作）。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description:
      '禁止 catch 到错误后无任何处理动作（引用/抛出/恢复分支/日志/注释均视为处理）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-closure-loop-var',
    rationale:
      'var 是函数级作用域，循环内闭包共享同一绑定，回调执行时读到的都是最后一次迭代的值；let 每次迭代独立绑定。与内置 eslint/no-loop-func 分工：内置覆盖所有函数表达式捕获（误报面宽）不启用，本条仅 var+捕获，语法可证。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止循环内 var 声明的变量被闭包捕获',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-array-map-side-effect',
    rationale:
      'map 的契约是「转换并产出新数组」，结果被丢弃说明意图是副作用，应使用 forEach；丢弃有返回值的映射结果多半是漏接 bug。回调漏 return 的场景由映射清单 array-callback-return 覆盖。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: '禁止丢弃 map 的返回结果（回调有返回值却被当作语句执行）',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-json-structured-clone',
    rationale:
      'JSON 往返会静默丢失 Date/Map/Set/undefined/函数/循环引用，是常见的数据损坏源；运行环境支持时用 structuredClone()。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止用 JSON 序列化做深拷贝',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-ignored-reduce-result',
    rationale:
      'reduce 的契约是聚合产出；结果被丢弃说明遍历目的与写法不符，聚合逻辑多半白做。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止丢弃 reduce/reduceRight 的聚合结果',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-empty-promise-catch',
    rationale:
      '空 catch 回调与空 catch 块同样危险；与 no-empty-catch 分工：本条管 promise 链的回调面。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    // T1.19 首例误报标注（text-rpg 写队列隔离模式）：high → medium
    confidence: 'medium',
    description: '禁止 .catch(() => {}) 形式的静默吞错',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-async-constructor-call',
    rationale:
      'constructor 无法 await，异步初始化被静默丢弃；应显式 void（表明 fire-and-forget）或将初始化移出构造器。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: '禁止 constructor 中调用本类 async 方法而不 await / void',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-sync-io-in-async',
    rationale:
      'async 的价值是让出事件循环；内部再调 *Sync 会阻塞整个进程，高并发下是吞吐杀手。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止在 async 函数内调用文件系统同步 API',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-hardcoded-credentials',
    tags: ['cwe-798', 'owasp-a07'],
    rationale:
      '硬编码凭证会随代码进仓库与构建产物，泄露后难以轮换；应走环境变量或密钥管理服务。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description:
      '禁止硬编码凭证（password/secret/token/api_key 等命名 + 字符串字面量）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-unsafe-regex',
    tags: ['cwe-1333', 'owasp-a05'],
    rationale:
      '量词修饰的分组外层再接量词会造成指数级回溯，恶意输入即可打挂服务（ReDoS）。完整可判定性不存在，本条按静态特征保守报。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '检测正则中的嵌套量词与重叠分支（ReDoS 静态特征）',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-prototype-pollution-syntax',
    tags: ['cwe-1321', 'owasp-a08'],
    rationale:
      '对 __proto__ 或 constructor.prototype 的写入会污染全局对象原型，影响所有对象实例——原型污染攻击的语法面。合并函数的数据流面由 M2 taint 接管（◆）。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止通过字面量/计算键写 __proto__ 与 constructor.prototype',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-child-process-nonliteral',
    tags: ['cwe-78', 'owasp-a03'],
    rationale:
      '拼接用户输入进 shell 命令是命令注入的直接入口；固定命令 + 白名单参数校验，或用 execFile/spawn（不经 shell）。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description:
      '禁止 child_process.exec/execSync 以及 shell:true 的 spawn/execFile 执行非字面量命令',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-non-literal-fs-filename',
    tags: ['cwe-22', 'owasp-a01'],
    rationale:
      '用户可控路径未经规范化即可用 ../ 逃逸基目录。confidence=low：仅报告供复核，禁止进入 CI 门禁。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'low',
    description: 'fs 文件 API 路径参数为非字面量时提示路径穿越风险',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-non-literal-require',
    tags: ['cwe-94', 'owasp-a03'],
    rationale:
      '动态模块说明符让加载的代码不可审计，攻击者可借路径拼接加载恶意模块；动态装配场景应使用显式映射表。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止 require()/import() 的模块说明符为非字面量',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-weak-hash',
    tags: ['cwe-327', 'owasp-a02'],
    rationale:
      'MD5/SHA1 已被证实存在碰撞攻击，用于完整性/签名场景不再安全；密码存储应用 bcrypt/argon2 等 KDF。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: '禁止 MD5/SHA1 哈希（crypto.createHash 字面量参数）',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-math-random-secret',
    tags: ['cwe-338', 'owasp-a02'],
    rationale:
      'Math.random 是可预测的伪随机数，用于凭证/令牌生成等于可猜测。限定同语句赋值以维持 none 检测层；跨语句追踪属 local（M2）。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description:
      '禁止 Math.random 赋值给敏感命名标识符（token/secret/otp/salt 等）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-sensitive-storage',
    tags: ['cwe-312', 'owasp-a02'],
    rationale:
      'Web Storage 可被任意同源脚本读取，XSS 一次即全丢；凭证应走 HttpOnly Cookie。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: '禁止向 localStorage/sessionStorage 写入凭证命名键',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-innerhtml-assignment',
    tags: ['cwe-79', 'owasp-a03'],
    rationale:
      '动态 HTML 注入是 XSS 主入口；纯字面量是静态内容不触发（单 severity，降噪走 allow/ignore）。数据流级检测由 M2 taint 接管（◆）。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: '禁止向 innerHTML/outerHTML/document.write 写入非字面量内容',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-sql-concat',
    tags: ['cwe-89', 'owasp-a03'],
    rationale:
      'SQL 语句内插用户输入即注入面；应使用参数化查询。检测特征：模板串以 SELECT/INSERT/UPDATE/DELETE 开头且含插值，或 SQL 字面量与非字面量拼接。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: '禁止模板插值/字符串拼接构造 SQL 语句',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-cors-wildcard',
    tags: ['cwe-942', 'owasp-a05'],
    rationale:
      '通配/反射任意来源使跨站请求可携带凭证读取响应，扩大 XSS/CSRF 影响面；应配置显式白名单。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description:
      '禁止 CORS 通配来源（Access-Control-Allow-Origin: * 或 cors origin:true）',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight/no-vm-dynamic-code',
    tags: ['cwe-94', 'owasp-a03'],
    rationale:
      '动态脚本执行 = 任意代码执行；new Function 已由映射清单 no-new-func 覆盖，本条管 vm 模块的 run 系列。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: '禁止 vm.runInContext 系执行非字面量脚本',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-insecure-cookie',
    tags: ['cwe-614', 'cwe-1004', 'owasp-a05'],
    rationale:
      '缺 HttpOnly 可被脚本读取（XSS 窃取会话），缺 Secure 会经明文传输。与内置 unicorn/no-document-cookie 分工：内置管 document.cookie 赋值，本条管 Set-Cookie 字符串与框架 cookie 选项。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description: 'Set-Cookie 缺少 HttpOnly/Secure 标志',
    defaultSeverity: 'warning'
  },
  // —— M3 召回扩充（juice-shop pending-human 收敛） ——
  {
    ruleId: 'lintsight/no-unsafe-trust-bypass',
    tags: ['cwe-79', 'owasp-a03'],
    rationale:
      'bypassSecurityTrust* 把动态内容标记为可信，框架不再净化；与 no-innerhtml-assignment 互补——后者管 DOM sink，本条管「信任标记」入口。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'medium',
    description:
      '禁止向 Angular bypassSecurityTrust* 传入非字面量内容（绕过 XSS 防护）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight/no-serve-index',
    tags: ['cwe-548', 'owasp-a05'],
    rationale:
      '目录浏览是信息暴露面（CWE-548）：暴露文件名、大小、修改时间供攻击者枚举；应仅按已知文件名提供下载（:file 路由）。',
    owner: 'lintsight-js',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description:
      '禁止用 serveIndex/serve-index 开启目录浏览（文件名/元数据暴露）',
    defaultSeverity: 'warning'
  },

  // —— M2 引擎规则（T2.3~T2.4 起；design-m2 §4.2 ruleId 命名空间 lintsight-engine/<name>） ——
  {
    ruleId: 'lintsight-engine/no-eval',
    tags: ['cwe-95'],
    owner: 'lintsight-engine',
    detection: 'syntax',
    status: 'active',
    confidence: 'high',
    description: 'eval() / Function() / new Function() 动态代码执行（CWE-95）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight-engine/no-path-traversal',
    tags: ['cwe-22'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    confidence: 'high',
    description: '外部可控文件名未消毒抵达 fs 读写（CWE-22）',
    defaultSeverity: 'error',
    // 数据流版命中（含证据链）时抑制同位置的语法级低置信版本（M2-DR5/§4.4 归属矩阵）
    supersedes: ['lintsight/no-non-literal-fs-filename']
  },
  {
    ruleId: 'lintsight-engine/no-command-injection',
    tags: ['cwe-78'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    confidence: 'high',
    description: '外部可控输入抵达 shell 执行（CWE-78）',
    defaultSeverity: 'error',
    // 同模式：taint 版（污染源才报）命中 → 抑制语法级超集（任何非字面量都报）同位置诊断
    supersedes: ['lintsight/no-child-process-nonliteral']
  },
  {
    ruleId: 'lintsight-engine/no-ssrf',
    tags: ['cwe-918'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    confidence: 'medium',
    description: '外部可控 URL 抵达服务端出站请求（CWE-918）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight-engine/no-prototype-pollution-merge',
    tags: ['cwe-1321'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    confidence: 'medium',
    description: '可控对象流入合并/深写目标（CWE-1321）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight-engine/arch-boundaries',
    owner: 'lintsight-engine',
    detection: 'local',
    status: 'active',
    confidence: 'high',
    description: 'zone 依赖方向约束（配置驱动）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight-engine/no-import-cycle',
    owner: 'lintsight-engine',
    detection: 'local',
    status: 'active',
    // FR-304② 循环依赖（opt-in）：词法解析口径（动态 import 非字面量/npm 包不解析）
    // → 保守近似，环报告的语义本身确定性高，但覆盖有边界
    confidence: 'medium',
    description: '循环依赖（Tarjan SCC；type-only 边不计）',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight-engine/no-deep-import',
    owner: 'lintsight-engine',
    detection: 'local',
    status: 'active',
    // FR-304③ exports 面约束（opt-in）：只约束声明 exports 的 workspace 包，
    // 条件分支不解析 → 键集超近似（凡键存在即放行）
    confidence: 'medium',
    description: '绕过 package.json exports 公共 API 的深导入',
    defaultSeverity: 'error'
  },
  {
    ruleId: 'lintsight-engine/no-open-redirect',
    tags: ['cwe-601'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    // M3 召回扩充（CWE-601）：可变量直达重定向 sink 即报；=== 精确校验的
    // 分支控制流不可判（v0 过程内口径），allowlist 子串匹配绕过属语义级——
    // 保守报告面，confidence 不上 high
    confidence: 'medium',
    description: '外部可控 URL 未精确匹配校验即进入重定向（开放重定向/钓鱼）',
    defaultSeverity: 'warning'
  },
  {
    ruleId: 'lintsight-engine/no-html-injection',
    tags: ['cwe-79'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    // O1b：绑定感知数据流版（DOM/React 明确 HTML sink；服务端响应 sink 待独立框架模型）
    confidence: 'medium',
    description: '外部可控输入未 HTML 清洗抵达 DOM/React HTML sink（CWE-79）',
    defaultSeverity: 'error',
    // DOM innerHTML/outerHTML 赋值与 M1 语法版重叠 → 同位置抑制
    supersedes: ['lintsight/no-innerhtml-assignment']
  },
  {
    ruleId: 'lintsight-engine/no-code-injection',
    tags: ['cwe-94', 'cwe-95'],
    owner: 'lintsight-engine',
    detection: 'taint',
    status: 'active',
    // O1b：数据流版；与语法版 no-eval 同位置重叠 → engine→engine 消解
    confidence: 'medium',
    description:
      '外部可控输入抵达 eval/Function/vm 动态代码执行 sink（CWE-94/95）',
    defaultSeverity: 'error',
    supersedes: ['lintsight-engine/no-eval']
  }
]

export function getRegistryEntry(ruleId: string): RegistryEntry | undefined {
  return registry.find((e) => e.ruleId === ruleId)
}

export function isRegistered(ruleId: string): boolean {
  return registry.some((e) => e.ruleId === ruleId)
}
