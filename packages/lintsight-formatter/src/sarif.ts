/**
 * SARIF 2.1.0 报告器（M2 T2.5，M3 补强；design-m2 §4.4/平台对接）：
 * 平台侧（代码扫描 UI / GitHub code scanning / 自研面板）的通用交换格式。
 * ruleId → results[].ruleId；severity error|warning|info → level error|warning|note。
 *
 * M3 补强（消费面验收）：
 * - driver.version/semanticVersion ← opts.toolVersion（cli 传 pkg.version；缺省省略）
 * - rules[] 增强元数据（name/shortDescription/defaultConfiguration/helpUri）——
 *   元数据源 = @lintsight/diagnostic 注册表，由 cli 构建为 SarifRuleMeta[] 传入
 *   （本包零依赖铁律）；无条目的 oxlint-native 规则仅 id+name 兜底
 * - results[].partialFingerprints.lintsightFingerprintV1 / V2 ← 诊断双指纹（O4）
 * - pathEvents → codeFlows（threadFlows[0].locations 按序 executionOrder）+ relatedLocations 双写；
 *   不写 kind 枚举字段（防 SARIF schema 违规），语义进 message.text
 * O3（本地合规）：
 * - 官方 SARIF 2.1.0 JSON Schema 离线测试校验（test/sarif-schema.ts）
 * - artifactLocation.uri / helpUri 合法 URI reference（路径逐段百分号编码）
 * - 规则元数据 fullDescription / help.text / properties.tags 可选输出
 * 快照 + schema 测试锁定（test/sarif.test.ts）。
 */

import type { PathEventLike, ReportLike } from './index'

export interface SarifRuleMeta {
  id: string
  name?: string
  shortDescription?: string
  /** 详细说明（SARIF fullDescription.text；注册表 rationale/description 来源） */
  fullDescription?: string
  defaultLevel?: 'error' | 'warning' | 'note'
  helpUri?: string
  /** 离线帮助文本（SARIF help.text，可选） */
  helpText?: string
  /** 规则标签（SARIF properties.tags，如 CWE 标签） */
  tags?: string[]
}

export interface SarifOptions {
  /** 工具版本（driver.version + semanticVersion）；缺省省略两字段 */
  toolVersion?: string
  /** 规则目录（registry 来源）；缺省时 rules[] 仅 id+name 兜底 */
  rules?: SarifRuleMeta[]
}

interface SarifLocation {
  /** relatedLocations 需唯一 id（1-based）；codeFlows 嵌套 location 可省略 */
  id?: number
  physicalLocation: {
    artifactLocation: { uri: string }
    region: { startLine: number; startColumn: number }
  }
  message?: { text: string }
}

interface SarifResult {
  ruleId: string
  ruleIndex: number
  level: 'error' | 'warning' | 'note'
  message: { text: string }
  locations: SarifLocation[]
  relatedLocations?: SarifLocation[]
  codeFlows?: {
    threadFlows: {
      locations: { executionOrder: number; location: SarifLocation }[]
    }[]
  }[]
  partialFingerprints?: Record<string, string>
  properties?: Record<string, unknown>
  suppressions?: {
    kind: 'external'
    status: 'accepted'
    justification: string
  }[]
}

function toLevel(severity: string): 'error' | 'warning' | 'note' {
  return severity === 'error'
    ? 'error'
    : severity === 'warning'
      ? 'warning'
      : 'note'
}

/** SARIF region 坐标 schema 下限 1（startLine/startColumn "minimum": 1）——
 * 无 labels 诊断的 0 值兜底夹取，防产出非法 SARIF（M3 review 发现 ③） */
function toRegion(
  line: number,
  column: number
): { startLine: number; startColumn: number } {
  return { startLine: Math.max(1, line), startColumn: Math.max(1, column) }
}

/**
 * 文件路径 → 合法 SARIF URI reference（O3）：
 * - 反斜杠归一为 `/`；
 * - 逐路径段 encodeURIComponent（保留 `/` 分隔符），空格/`#`/`?`/中文均转义；
 * - 普通相对 POSIX 路径（`src/lib/db.ts`）保持不变。
 */
export function toArtifactUri(file: string): string {
  return file
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/** 证据链事件 → SARIF location（message 承载 kind 语义，不落 schema 外字段） */
function eventLocation(
  file: string,
  ev: PathEventLike,
  id?: number
): SarifLocation {
  return {
    ...(id !== undefined ? { id } : {}),
    physicalLocation: {
      // O1c 预留：跨文件事件优先使用事件自己的 file；当前同文件回落到诊断文件
      artifactLocation: { uri: toArtifactUri(ev.file ?? file) },
      region: toRegion(ev.line, ev.column)
    },
    message: { text: `${ev.kind}: ${ev.node}` }
  }
}

export function formatSarif(
  report: ReportLike,
  opts: SarifOptions = {}
): string {
  const ruleIds = [...new Set(report.diagnostics.map((d) => d.ruleId))].sort()
  const ruleIndex = new Map(ruleIds.map((id, i) => [id, i]))
  const metaById = new Map((opts.rules ?? []).map((m) => [m.id, m]))

  const results: SarifResult[] = report.diagnostics.map((d) => {
    const location: SarifLocation = {
      physicalLocation: {
        artifactLocation: { uri: toArtifactUri(d.file) },
        region: toRegion(d.span.line, d.span.column)
      }
    }
    const events = d.pathEvents ?? []
    return {
      ruleId: d.ruleId,
      ruleIndex: ruleIndex.get(d.ruleId)!,
      level: toLevel(d.severity),
      message: { text: d.message },
      locations: [location],
      // 证据链双写：codeFlows（平台 taint 路径可视化）+ relatedLocations（UI 侧跳转锚点）
      ...(events.length > 0
        ? {
            codeFlows: [
              {
                threadFlows: [
                  {
                    locations: events.map((ev, i) => ({
                      // threadFlowLocation 规范序号属性（schema 外禁 step）
                      executionOrder: i + 1,
                      location: eventLocation(d.file, ev)
                    }))
                  }
                ]
              }
            ],
            relatedLocations: events.map((ev, i) =>
              eventLocation(d.file, ev, i + 1)
            )
          }
        : {}),
      ...(d.fingerprint || d.fingerprintV2
        ? {
            partialFingerprints: {
              ...(d.fingerprint
                ? { lintsightFingerprintV1: d.fingerprint }
                : {}),
              ...(d.fingerprintV2
                ? { lintsightFingerprintV2: d.fingerprintV2 }
                : {})
            }
          }
        : {}),
      // O2 baseline：SARIF 标准 suppressions（existing = 已接受外部抑制）；
      // properties.baselineStatus 保留显式分类（new/existing）
      ...(d.baselineStatus
        ? {
            properties: { baselineStatus: d.baselineStatus },
            ...(d.baselineStatus === 'existing'
              ? {
                  suppressions: [
                    {
                      kind: 'external' as const,
                      status: 'accepted' as const,
                      justification: 'matched lintsight baseline'
                    }
                  ]
                }
              : {})
          }
        : {})
    }
  })

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'lintsight',
            informationUri: 'https://github.com/belos-street/lintsight',
            ...(opts.toolVersion
              ? {
                  version: opts.toolVersion,
                  semanticVersion: opts.toolVersion
                }
              : {}),
            rules: ruleIds.map((id) => {
              const meta = metaById.get(id)
              return {
                id,
                // 末段名称兜底（"lintsight/no-x" → "no-x"），无目录也有可读 name
                name: meta?.name ?? id.split('/').pop()!,
                ...(meta?.shortDescription
                  ? { shortDescription: { text: meta.shortDescription } }
                  : {}),
                ...(meta?.fullDescription
                  ? { fullDescription: { text: meta.fullDescription } }
                  : {}),
                ...(meta?.defaultLevel
                  ? {
                      defaultConfiguration: {
                        level: meta.defaultLevel
                      }
                    }
                  : {}),
                ...(meta?.helpUri ? { helpUri: meta.helpUri } : {}),
                ...(meta?.helpText ? { help: { text: meta.helpText } } : {}),
                ...(meta?.tags && meta.tags.length > 0
                  ? { properties: { tags: meta.tags } }
                  : {})
              }
            })
          }
        },
        results
      }
    ]
  }
  return JSON.stringify(sarif, null, 2)
}
