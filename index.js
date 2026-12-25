/**
 * dsh-ai-consult — let any agent consult the other AI providers already
 * configured in this DSH profile (for example via Settings -> Subscriptions:
 * ChatGPT/Codex, Grok, Gemini/Google AI Ultra, Claude, and others).
 *
 * This plugin is Host-only and dependency-free. It adds two tools:
 *
 *   ai_catalog  list provider routes and the models each route advertises
 *   ask_ai      ask one exact provider/model route a plain question and return
 *               only the final text answer (no tools, no workspace access, no
 *               agent loop on the remote side)
 *
 * The consulted model is pinned per provider the first time it is used, so
 * later calls cannot silently switch to a different model for that provider.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export const name = 'dsh-ai-consult'
export const inject = ['llm']

/** Model aliases accepted in place of a registered provider route id. */
const PROVIDER_ALIASES = {
  chatgpt: 'codex',
  openai: 'codex',
  codex: 'codex',
  claude: 'claude',
  anthropic: 'claude',
  grok: 'grok',
  xai: 'grok',
  gemini: 'google-ai-ultra',
  google: 'google-ai-ultra',
  'google-ai-ultra': 'google-ai-ultra',
  copilot: 'copilot',
  kimi: 'kimi',
  glm: 'glm',
  qwen: 'qwen',
}

const MAX_ANSWER_CHARS = 30000
const STREAM_TIMEOUT_MS = 300000

function stateDir() {
  const home = process.env.DSH_HOME
  return path.join(home && home.trim() ? home : path.join(os.homedir(), '.dsh'), 'plugins', 'ai-consult')
}

const lockFilePath = () => path.join(stateDir(), 'locks.json')
let writeChain = Promise.resolve()
let warned = false
function warn(ctx, message) {
  if (warned) return
  warned = true
  try {
    if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(`dsh-ai-consult: ${message}`)
  } catch {
    // logging is best-effort
  }
}

/**
 * Read the lock file on every call (never cached), so deleting or editing
 * `locks.json` takes effect on the next `ask_ai` without restarting DSH.
 */
async function loadLocks(ctx) {
  try {
    const parsed = JSON.parse(await readFile(lockFilePath(), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(ctx, `could not read model locks: ${error?.message ?? String(error)}`)
    return {}
  }
}

async function writeLocks(ctx, locks) {
  const file = lockFilePath()
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  try {
    await writeFile(tmp, JSON.stringify(locks, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    warn(ctx, `could not persist model locks: ${error?.message ?? String(error)}`)
  }
}

/**
 * Pin one provider to a model, or return the model already pinned to it.
 * Writes are serialised so concurrent first calls agree on one model.
 */
function pinModel(ctx, provider, candidate) {
  const task = writeChain.then(async () => {
    const locks = await loadLocks(ctx)
    if (typeof locks[provider] === 'string' && locks[provider].length > 0) return locks[provider]
    if (candidate === undefined) return undefined
    locks[provider] = candidate
    await writeLocks(ctx, locks)
    return candidate
  })
  writeChain = task.then(() => {}, () => {})
  return task
}

function normalizeProvider(raw, knownIds) {
  const key = String(raw ?? '').trim().toLowerCase()
  if (knownIds.includes(key)) return key
  const alias = PROVIDER_ALIASES[key]
  if (alias !== undefined && (knownIds.length === 0 || knownIds.includes(alias))) return alias
  return key
}

async function resolveProvider(llm, raw) {
  const providers = await llm.listProviders()
  const knownIds = providers.map((p) => p.id)
  const id = normalizeProvider(raw, knownIds)
  const found = providers.find((p) => p.id === id)
  if (found === undefined) {
    throw new Error(
      `AI provider "${String(raw)}" is not registered in this profile. ` +
        `Available providers: ${knownIds.length > 0 ? knownIds.join(', ') : '(none)'}. ` +
        'Log in to an account in Settings -> Subscriptions first.',
    )
  }
  return found
}

function describeModels(models) {
  return models.map((m) => {
    const item = { id: String(m.id), name: String(m.name ?? m.id) }
    if (typeof m.description === 'string' && m.description.length > 0) item.description = m.description
    if (Array.isArray(m.inputModalities) && m.inputModalities.length > 0) {
      item.inputModalities = m.inputModalities.map(String)
    }
    return item
  })
}

function answerFromChunks(chunks) {
  const deltas = new Map() // index -> text from deltas
  const closed = new Map() // index -> final text from block-end
  let usage
  let finish
  let reasoning = ''
  for (const chunk of chunks) {
    if (chunk === null || typeof chunk !== 'object') continue
    switch (chunk.type) {
      case 'text-delta':
        deltas.set(chunk.index, (deltas.get(chunk.index) ?? '') + String(chunk.text ?? ''))
        break
      case 'reasoning-delta':
        reasoning += String(chunk.text ?? '')
        break
      case 'block-end':
        if (chunk.block?.type === 'text') {
          const text = typeof chunk.block.text === 'string' ? chunk.block.text : ''
          closed.set(chunk.index, text.length > 0 ? text : (deltas.get(chunk.index) ?? ''))
        }
        break
      case 'usage':
        usage = chunk.usage
        break
      case 'finish':
        finish = chunk.reason
        break
      default:
        break
    }
  }
  const indexes = new Set([...deltas.keys(), ...closed.keys()])
  const ordered = [...indexes].filter((i) => typeof i === 'number').sort((a, b) => a - b)
  let text = ordered.map((i) => closed.get(i) ?? deltas.get(i) ?? '').join('')
  if (text.length === 0 && ordered.length === 0) text = [...closed.values()].join('')
  return { text, reasoning, usage, finish }
}

function makeAskTool(ctx, llm) {
  return {
    name: 'ask_ai',
    description:
      '向设置 → 订阅 里已登录的另一个 AI 问一个自带完整上下文的问题，只返回它的最终文字回答。' +
      '被咨询的模型是直接调用：没有 DSH 工具、没有工作区权限、没有会话历史，不能执行命令或改文件。' +
      '适合二次意见、翻译、事实核查、查资料。每个 provider 第一次使用时会锁定模型，之后不能再切换到别的模型；' +
      '除非你知道那就是锁定模型，否则不要传 `model`。生图请用 image_generate 工具，不要用 ask_ai。',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          description:
            'provider 路由或别名：codex/chatgpt（ChatGPT）、grok（xAI）、google-ai-ultra/gemini（Gemini）、' +
            'claude/anthropic、copilot、kimi、glm、qwen，或 ai_catalog 返回的其他 provider id。',
        },
        prompt: { type: 'string', description: '给另一个 AI 的完整问题或任务，带上它需要的全部上下文。' },
        model: {
          type: 'string',
          description:
            '可选的精确模型 id。不传就用该 provider 已锁定的模型（未锁定则锁定第一个模型）。' +
            '已锁定后再传不同模型会被拒绝。',
        },
        system: { type: 'string', description: '可选的系统指令。' },
        maxTokens: { type: 'integer', minimum: 1, description: '可选的输出 token 上限。' },
        temperature: { type: 'number', minimum: 0, maximum: 2, description: '可选的采样温度。' },
      },
      required: ['provider', 'prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          provider: { type: 'string' },
          model: { type: 'string' },
          text: { type: 'string' },
          finishReason: { type: 'string' },
          truncated: { type: 'boolean' },
        },
        required: ['provider', 'model', 'text', 'finishReason', 'truncated'],
        additionalProperties: true,
      },
      render(_args, value) {
        const head = `[${value.provider} / ${value.model}]`
        const body = value.text && value.text.length > 0
          ? value.text
          : value.reasoning && value.reasoning.length > 0
            ? `(no final text; reasoning only)\n${value.reasoning}`
            : '(empty response)'
        return [{ type: 'text', text: `${head}\n${body}${value.truncated ? '\n[answer truncated]' : ''}` }]
      },
    },
    timeoutMs: STREAM_TIMEOUT_MS + 30000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const provider = await resolveProvider(llm, args.provider)
      const locks = await loadLocks(ctx)
      const pinned = typeof locks[provider.id] === 'string' && locks[provider.id].length > 0 ? locks[provider.id] : undefined
      const requested = typeof args.model === 'string' && args.model.trim().length > 0 ? args.model.trim() : undefined
      if (pinned !== undefined && requested !== undefined && requested !== pinned) {
        throw new Error(
          `provider "${provider.id}" 已锁定到模型 "${pinned}"，不能再切换到 "${requested}"。` +
            '不传 `model` 即使用锁定模型；确需重置请删除 ~/.dsh/plugins/ai-consult/locks.json 后重试。',
        )
      }
      let model = pinned ?? requested
      if (model === undefined) {
        let models
        try {
          models = await llm.listModels(provider.id)
        } catch (error) {
          throw new Error(
            `读取 provider "${provider.id}" 的模型目录失败：${error?.message ?? String(error)}。` +
              '请到 设置 → 订阅 检查该账号是否已登录。',
          )
        }
        if (!Array.isArray(models) || models.length === 0) {
          throw new Error(
            `provider "${provider.id}" 没有可用模型。请到 设置 → 订阅 登录该服务商，` +
              '或显式传入一个模型 id。',
          )
        }
        model = String(models[0].id)
      } else if (pinned === undefined && requested !== undefined) {
        // Validate an explicit first choice against the live catalog before
        // pinning it, so a typo cannot become the permanent locked model.
        try {
          const models = await llm.listModels(provider.id)
          if (Array.isArray(models) && models.length > 0 && !models.some((m) => String(m.id) === requested)) {
            throw new Error(
              `模型 "${requested}" 不在 provider "${provider.id}" 的目录里。可用模型：` +
                models.map((m) => String(m.id)).join(', '),
            )
          }
        } catch (error) {
          if (error?.message?.startsWith('模型 "')) throw error
          // Catalog unavailable: trust the explicit id the caller supplied.
        }
      } else if (pinned !== undefined) {
        // A model that disappeared from the catalog stays locked unless the
        // operator edits the lock file; surface an actionable message only
        // when the call actually fails below.
      }
      model = await pinModel(ctx, provider.id, model)
      if (model === undefined) throw new Error(`provider "${provider.id}" 没有已锁定的模型`)
      if (requested !== undefined && model !== requested) {
        throw new Error(
          `provider "${provider.id}" 已锁定到模型 "${model}"，不能再切换到其他模型。` +
            '不传 `model` 即使用锁定模型；确需重置请删除 ~/.dsh/plugins/ai-consult/locks.json 后重试。',
        )
      }

      const controller = new AbortController()
      const onAbort = () => controller.abort(exec.signal?.reason)
      if (exec.signal) {
        if (exec.signal.aborted) controller.abort(exec.signal.reason)
        else exec.signal.addEventListener('abort', onAbort, { once: true })
      }
      const timer = setTimeout(() => controller.abort(new Error('ask_ai timed out')), STREAM_TIMEOUT_MS)
      const options = {
        provider: provider.id,
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: String(args.prompt) }] }],
        signal: controller.signal,
      }
      if (typeof args.system === 'string' && args.system.length > 0) options.system = args.system
      if (typeof args.maxTokens === 'number') options.maxTokens = args.maxTokens
      if (typeof args.temperature === 'number') options.temperature = args.temperature

      const chunks = []
      try {
        for await (const chunk of llm.stream(options)) chunks.push(chunk)
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error(`ask_ai was cancelled or timed out: ${controller.signal.reason?.message ?? 'aborted'}`)
        }
        throw error
      } finally {
        clearTimeout(timer)
        if (exec.signal) exec.signal.removeEventListener('abort', onAbort)
      }

      const { text, reasoning, usage, finish } = answerFromChunks(chunks)
      const kind = finish?.kind
      if (kind === 'error') {
        const failure = finish.failure ?? {}
        throw new Error(
          `Provider "${provider.id}" failed${failure.code ? ` (${failure.code})` : ''}: ${failure.message ?? 'unknown error'}`,
        )
      }
      if (kind === 'aborted') {
        throw new Error(
          `Provider "${provider.id}" aborted${finish.failure?.message ? `: ${finish.failure.message}` : ''}`,
        )
      }
      let truncated = kind === 'max-tokens'
      let outText = text
      if (outText.length > MAX_ANSWER_CHARS) {
        outText = outText.slice(0, MAX_ANSWER_CHARS) + `\n…[${text.length - MAX_ANSWER_CHARS} more characters omitted]`
        truncated = true
      }
      const value = {
        provider: provider.id,
        model,
        text: outText,
        finishReason: typeof kind === 'string' ? kind : 'stop',
        truncated,
      }
      if (typeof reasoning === 'string' && reasoning.length > 0) value.reasoning = reasoning.slice(0, 4000)
      if (usage && typeof usage === 'object') value.usage = usage
      return value
    },
  }
}

function makeCatalogTool(ctx, llm) {
  return {
    name: 'ai_catalog',
    description:
      '列出本 profile 注册的 AI provider 路由（例如 codex/ChatGPT、grok、google-ai-ultra/Gemini、claude）以及各自的模型目录，' +
      '还有咨询时已锁定的模型。把返回的 provider id 和 model id 传给 ask_ai。账号登录与剩余用量在设置 → 订阅 里查看。',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          description: '可选的 provider id 或别名，只看一个 provider。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const lines = []
        for (const p of value.providers ?? []) {
          lines.push(`${p.id} — ${p.name}${p.lockedModel ? ` (pinned: ${p.lockedModel})` : ''}`)
          if (p.error) lines.push(`  error: ${p.error}`)
          for (const m of p.models ?? []) lines.push(`  - ${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ''}`)
          if (!p.error && (p.models ?? []).length === 0) lines.push('  (no models advertised — is the account logged in?)')
        }
        return [{ type: 'text', text: lines.length > 0 ? lines.join('\n') : '(no AI providers registered)' }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const locks = await loadLocks(ctx)
      const providers = await llm.listProviders()
      const filterRaw = typeof args.provider === 'string' ? args.provider.trim() : ''
      const filterId = filterRaw ? normalizeProvider(filterRaw, providers.map((p) => p.id)) : undefined
      const selected = filterId === undefined ? providers : providers.filter((p) => p.id === filterId)
      if (filterId !== undefined && selected.length === 0) {
        throw new Error(
          `AI provider "${filterRaw}" is not registered. Available: ${providers.map((p) => p.id).join(', ') || '(none)'}`,
        )
      }
      const result = []
      for (const provider of selected) {
        const entry = {
          id: provider.id,
          name: String(provider.name ?? provider.id),
          models: [],
        }
        if (typeof locks[provider.id] === 'string') entry.lockedModel = locks[provider.id]
        try {
          entry.models = describeModels(await llm.listModels(provider.id))
        } catch (error) {
          entry.error = error?.message ?? String(error)
        }
        result.push(entry)
      }
      return { providers: result }
    },
  }
}

export function apply(ctx, _config) {
  const llm = ctx.get('llm') ?? ctx.llm
  if (!llm) throw new Error('dsh-ai-consult requires the llm service')
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.tools
    toolsCtx.effect(() => tools.register(makeCatalogTool(ctx, llm)), 'dsh-ai-consult: ai_catalog tool')
    toolsCtx.effect(() => tools.register(makeAskTool(ctx, llm)), 'dsh-ai-consult: ask_ai tool')
  })
}
