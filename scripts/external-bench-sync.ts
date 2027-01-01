/**
 * 外部测试集同步（独立于 PR 回归语料；默认不参与普通 CI）：
 * 按 benchmarks/external.json 的 commit 拉取到 benchmarks/external/<name>。
 *
 * 用法：
 *   bun run external:sync                    # 同步全部数据集
 *   bun run external:sync -- --suite secbench,ossf-cve
 *   bun run external:sync -- --refresh       # commit 不一致时删除重拉
 *   bun run external:sync -- --list          # 仅列 manifest
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const MANIFEST_PATH = path.join(ROOT, 'benchmarks', 'external.json')
export const EXTERNAL_ROOT = path.join(ROOT, 'benchmarks', 'external')

export interface ExternalDataset {
  name: string
  repo: string
  commit: string
  mode: 'shallow' | 'sparse'
  sparsePaths?: string[]
  description?: string
  runner: string
}

export interface ExternalManifest {
  version: number
  datasets: ExternalDataset[]
}

export function defaultExternalRoot(): string {
  return EXTERNAL_ROOT
}

export async function readExternalManifest(): Promise<ExternalManifest> {
  const manifest = JSON.parse(
    await readFile(MANIFEST_PATH, 'utf8')
  ) as ExternalManifest
  if (!Array.isArray(manifest.datasets) || manifest.datasets.length === 0) {
    throw new Error('benchmarks/external.json: datasets 不能为空')
  }
  for (const d of manifest.datasets) {
    if (!d.name || !d.repo || !/^[0-9a-f]{40}$/i.test(d.commit)) {
      throw new Error(`benchmarks/external.json: 数据集 '${d.name}' 缺少有效 commit（40 位 SHA）`)
    }
    if (d.mode !== 'shallow' && d.mode !== 'sparse') {
      throw new Error(`benchmarks/external.json: '${d.name}' mode 必须是 shallow|sparse`)
    }
  }
  return manifest
}

async function git(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ])
  if (code !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（${cwd}）: ${err.slice(0, 500)}`)
  }
  return out.trim()
}

export async function syncDataset(
  d: ExternalDataset,
  opts: { root?: string; refresh?: boolean; quiet?: boolean } = {}
): Promise<{ updated: boolean; commit: string; dir: string }> {
  const root = opts.root ?? EXTERNAL_ROOT
  const dir = path.join(root, d.name)
  if (existsSync(dir) && !opts.refresh) {
    let head: string | null = null
    try {
      head = await git(['rev-parse', 'HEAD'], dir)
    } catch (e) {
      void e
    }
    if (head === d.commit) {
      return { updated: false, commit: head, dir }
    }
    throw new Error(
      `external:${d.name}: 本地 commit ${head ?? 'unknown'} ≠ manifest ${d.commit}；请加 --refresh 重拉`
    )
  }
  if (existsSync(dir)) await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await git(['init', '-q'], dir)
  await git(['remote', 'add', 'origin', d.repo], dir)
  if (d.mode === 'sparse') {
    await git(
      ['fetch', '--depth', '1', '--filter=blob:none', 'origin', d.commit],
      dir
    )
    await git(['sparse-checkout', 'init', '--cone'], dir)
    await git(
      ['sparse-checkout', 'set', ...(d.sparsePaths ?? [])],
      dir
    )
  } else {
    await git(['fetch', '--depth', '1', 'origin', d.commit], dir)
  }
  await git(['checkout', '-q', 'FETCH_HEAD'], dir)
  const head = await git(['rev-parse', 'HEAD'], dir)
  if (head !== d.commit) {
    throw new Error(
      `external:${d.name}: checkout 后 commit ${head} ≠ manifest ${d.commit}`
    )
  }
  void opts.quiet
  return { updated: true, commit: head, dir }
}

export function parseSuiteList(
  raw: string | undefined,
  all: string[]
): string[] {
  if (!raw || raw.trim() === '') return [...all]
  const names = [
    ...new Set(
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ]
  const unknown = names.filter((n) => !all.includes(n))
  if (unknown.length > 0) {
    throw new Error(
      `未知 suite: ${unknown.join(', ')}（可用：${all.join(', ')}）`
    )
  }
  return names
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const manifest = await readExternalManifest()
  if (argv.includes('--list')) {
    for (const d of manifest.datasets) {
      console.log(`${d.name}\t${d.mode}\t${d.commit}\t${d.repo}`)
    }
    return
  }
  const suiteIndex = argv.indexOf('--suite')
  const suiteRaw =
    suiteIndex >= 0 && argv[suiteIndex + 1] ? argv[suiteIndex + 1] : undefined
  const names = parseSuiteList(
    suiteRaw,
    manifest.datasets.map((d) => d.name)
  )
  const refresh = argv.includes('--refresh')
  const rootIndex = argv.indexOf('--root')
  const root =
    rootIndex >= 0 && argv[rootIndex + 1]
      ? path.resolve(ROOT, argv[rootIndex + 1])
      : EXTERNAL_ROOT
  const selected = names.map((n) => manifest.datasets.find((d) => d.name === n)!)
  for (const d of selected) {
    const res = await syncDataset(d, { root, refresh })
    console.log(
      `external: ${d.name}@${res.commit.slice(0, 7)} ${res.updated ? 'cloned' : 'ok'}`
    )
  }
}

if (import.meta.main) {
  await main().catch((e) => {
    console.error(
      `external:sync FAILED — ${e instanceof Error ? e.message : String(e)}`
    )
    process.exit(2)
  })
}
