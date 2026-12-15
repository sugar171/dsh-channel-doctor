#!/usr/bin/env node
/**
 * dsh-channel-doctor — DeepSeek Harness 账号渠道自检工具
 *
 * 遍历 Channel Pack 插件（@ebony-vinyl/dsh-our-free-model）接入的全部账号，
 * 每个账号向代表模型发一次真实推理请求，汇总「通过 / 失败」与失败原因分类。
 *
 * 原理：复用 harness 自带的 `account.test` RPC（其语义为「无条件发一次真实请求、
 * 不写任何存储、不污染账号状态」，见插件源码 pack.js case "account.test"）。
 * 通过浏览器会话签名 cookie 直连 `POST /api/channel-pack`，无需 launch token。
 *
 * 用法：
 *   node dsh-channel-doctor.mjs                # 全部 provider 全部账号
 *   node dsh-channel-doctor.mjs --provider qoder --provider trae
 *   node dsh-channel-doctor.mjs --dry-run      # 只列账号，不发请求
 *   node dsh-channel-doctor.mjs --json         # 输出机器可读 JSON
 *   node dsh-channel-doctor.mjs --timeout 60000
 *
 * 退出码：0 = 全部通过；1 = 存在失败；2 = 无法连接 harness / 未授权。
 */

import { readFileSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── 可调参数 ────────────────────────────────────────────────────────────────
const DEFAULT_BASE = process.env.DSH_BASE_URL ?? 'http://127.0.0.1:60349'
const PROBE_TIMEOUT_MS = 120000 // 单账号探测超时（account.test 内部预算 80s）
const DEFAULT_TEST_TIMEOUT = 30000 // 单账号 RPC 外层超时
// 各 provider 的代表模型。来源：插件各 product 的 FALLBACK_MODELS 表（pack.js），
// 优先选「免费额度消耗最低 / 最稳定」的官方模型，避免误报为「通道坏」。
const REPRESENTATIVE_MODEL = {
  qoder: 'ultimate',
  qodercn: 'gmodel',
  minimax: 'MiniMax-M3',
  lobsterai: 'deepseek-v4-flash',
  loomy: 'GLM-5.3-Flash',
  trae: 'glm-5.4',
  cline: 'cline-free/mimo-v2.6-flash',
  raccoon: 'sn-sensenova-6-8-flash',
  zcode: 'GLM-5.3-Flash',
  opencode: 'deepseek-v4.1-flash-free',
  gemini: 'gemini-3.8-flash',
}

// ── 参数解析 ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = { providers: [], dryRun: false, json: false, timeout: DEFAULT_TEST_TIMEOUT }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--provider') opts.providers.push(argv[++i])
    else if (a.startsWith('--provider=')) opts.providers.push(a.slice(11))
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--json') opts.json = true
    else if (a === '--timeout') opts.timeout = Number(argv[++i]) || DEFAULT_TEST_TIMEOUT
    else if (a === '--timeout=') opts.timeout = Number(a.slice(10)) || DEFAULT_TEST_TIMEOUT
    else if (a === '--base') opts.base = argv[++i]
    else if (a === '--base=') opts.base = a.slice(7)
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0) }
    else if (a === '--version' || a === '-v') { console.log('dsh-channel-doctor v1.0.0'); process.exit(0) }
    else { console.error(`未知参数: ${a}`); printHelp(); process.exit(2) }
  }
  return opts
}

function printHelp() {
  console.log(`dsh-channel-doctor — DeepSeek Harness 账号渠道自检

用法:
  node dsh-channel-doctor.mjs [选项]

选项:
  --provider <id>    只测指定 provider（可重复），缺省测全部
  --base <url>       harness 地址（默认 http://127.0.0.1:60349）
  --dry-run          只列出账号与代表模型，不发真实请求
  --timeout <ms>     单账号 RPC 超时（默认 ${DEFAULT_TEST_TIMEOUT}）
  --json             输出 JSON（机器可读）
  -h, --help         帮助
  -v, --version      版本

说明:
  每个账号只向「代表模型」发 1 次真实推理（prompt 固定为「只回答两个字:收到」）。
  依赖 harness 的 account.test RPC：无条件发请求、不写存储、不污染账号状态。
  需要本机已运行 DeepSeek Harness，且 ~/.dsh/.credentials.yaml 含浏览器会话 secret。
`)
}

// ── 签名 cookie（与 harness browser-auth 相同的算法）────────────────────────
const b64url = (b) => Buffer.from(b).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')

function loadSecret() {
  const credPath = join(homedir(), '.dsh', '.credentials.yaml')
  const raw = readFileSync(credPath, 'utf8')
  const m = raw.match(/secret:\s*(\S+)/)
  if (!m) throw new Error(`未在 ${credPath} 找到浏览器会话 secret`)
  return Buffer.from(m[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64')
}

function buildCookie(baseUrl) {
  const authority = new URL(baseUrl).host // HTTP 用 host，HTTPS 用 origin（与 harness 一致）
  const secret = loadSecret()
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(authority).digest())
  const now = Date.now()
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + 30 * 1440 * 60 * 1000 }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  return `${name}=v1.${body}.${sig}`
}

// ── RPC 调用 ────────────────────────────────────────────────────────────────
async function rpc(base, cookie, method, payload, timeoutMs) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${base}/api/channel-pack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: `doc${Date.now()}${Math.random().toString(36).slice(2, 6)}`, method: 'channel-pack', payload: { method, payload } }),
      signal: ctrl.signal,
    })
    const text = await res.text()
    if (!res.ok) return { http: res.status, raw: text.slice(0, 300) }
    try { return JSON.parse(text) } catch { return { http: res.status, raw: text.slice(0, 300) } }
  } catch (e) {
    return { error: e.name === 'AbortError' ? 'timeout' : String(e.message || e) }
  } finally { clearTimeout(timer) }
}

function unwrap(resp) {
  // 返回 { ok, value } 或 { ok, error } 或传输层错误
  if (resp?.error) return { transport: resp.error }
  if (resp?.http) return { transport: `http ${resp.http}` }
  const inner = resp?.result ?? resp // reply() 包在 result 里
  if (inner?.ok === false) return { rpcError: inner.error?.message ?? inner.error ?? 'unknown' }
  return { value: inner?.value ?? inner?.value }
}

// ── 失败原因分类 ────────────────────────────────────────────────────────────
function classify(msg = '') {
  const m = String(msg)
  if (/仍受限|pricingUrl|pricing|付费|订阅/i.test(m)) return '付费墙 / 额度耗尽'
  if (/风控|停用|恢复|反代|共享.*额度|永久停用/i.test(m)) return '账号被上游风控停用'
  if (/param is invalid|4001|自定义模型|不可调用/i.test(m)) return '模型 ID 不被上游接受'
  if (/exceed quota|额度用尽|1005|配额/i.test(m)) return '免费额度用尽'
  if (/限流|429|rate.?limit|并发/i.test(m)) return '限流'
  if (/token|unauthorized|401|登录|过期|失效/i.test(m)) return '凭证失效'
  if (m.trim() === '') return '无消息（上游空响应）'
  return '其他'
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const base = opts.base ?? DEFAULT_BASE
  const timeout = opts.timeout

  let cookie
  try { cookie = buildCookie(base) } catch (e) {
    console.error(`✗ 无法构建签名 cookie: ${e.message}`)
    console.error('  请确认本机已运行 DeepSeek Harness 且 ~/.dsh/.credentials.yaml 存在浏览器会话 secret。')
    process.exit(2)
  }

  // 1) 枚举账号（按 provider）
  const providers = opts.providers.length
    ? opts.providers
    : Object.keys(REPRESENTATIVE_MODEL)

  const accounts = []
  for (const provider of providers) {
    const r = await rpc(base, cookie, 'account.list', { provider }, timeout)
    const u = unwrap(r)
    if (u.transport || u.rpcError) {
      console.error(`⚠ 获取 ${provider} 账号失败: ${u.transport ?? u.rpcError}`)
      continue
    }
    for (const a of u.value?.accounts ?? []) {
      if (a.enabled === false) continue // 自检默认跳过停用账号
      accounts.push({ accountId: a.id, provider, label: a.label ?? a.nickname ?? a.identity ?? a.id })
    }
  }

  if (accounts.length === 0) {
    console.error('✗ 未发现任何启用的账号。请先在 Channel Pack 面板添加/登录账号。')
    process.exit(2)
  }

  console.log(`\n共发现 ${accounts.length} 个启用账号（${[...new Set(accounts.map((a) => a.provider))].join(', ')}）\n`)

  if (opts.dryRun) {
    for (const a of accounts) {
      console.log(`  · ${a.provider}/${a.label}  →  代表模型 ${REPRESENTATIVE_MODEL[a.provider] ?? '(未配置)'}`)
    }
    console.log('\n[dry-run] 未发送任何请求。去掉 --dry-run 执行真实探测。')
    process.exit(0)
  }

  // 2) 逐账号探测
  const results = []
  for (const a of accounts) {
    const modelId = REPRESENTATIVE_MODEL[a.provider]
    if (!modelId) { results.push({ ...a, modelId: null, ok: false, msg: '未配置代表模型' }); continue }
    const started = Date.now()
    process.stdout.write(`  ⏳ ${a.provider}/${a.label}  ${modelId} ...`)
    const r = await rpc(base, cookie, 'account.test', { accountId: a.accountId, modelId }, PROBE_TIMEOUT_MS)
    const elapsed = Date.now() - started
    const u = unwrap(r)
    const v = u.value
    const ok = v?.ok === true
    const msg = v?.message ?? (u.rpcError ?? u.transport ?? '')
    process.stdout.write(`\r  ${ok ? '✅' : '❌'} ${a.provider}/${a.label}  ${modelId}  ${elapsed}ms${msg ? ` — ${msg}` : ''}\n`)
    results.push({ ...a, modelId, ok, elapsed, msg, category: ok ? '通过' : classify(msg) })
  }

  // 3) 汇总
  const pass = results.filter((r) => r.ok).length
  const fail = results.length - pass
  const byCat = {}
  for (const r of results) if (!r.ok) byCat[r.category] = (byCat[r.category] ?? 0) + 1

  if (opts.json) {
    console.log(JSON.stringify({ total: results.length, pass, fail, byCategory: byCat, results }, null, 2))
  } else {
    console.log('\n===== 汇总 =====')
    for (const r of results) {
      console.log(`  ${r.ok ? '✅' : '❌'} ${r.provider}/${r.label}  ${r.modelId}  ${r.elapsed ?? '-'}ms${r.msg ? ` — ${r.msg}` : ''}`)
    }
    console.log(`\n通过 ${pass}/${results.length}`)
    if (fail > 0) {
      console.log('\n失败分类:')
      for (const [cat, n] of Object.entries(byCat)) console.log(`  ${cat}: ${n}`)
    }
  }

  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error('✗ 未预期错误:', e); process.exit(2) })
