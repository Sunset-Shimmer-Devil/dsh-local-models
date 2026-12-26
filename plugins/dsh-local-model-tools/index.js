import { defineTool } from '@deepseek-ai/dsh-tools'

/**
 * 本地模型工具精简与按需加载。
 *
 * 桌面配置挂载了 REA、LibTV 等大量全局 MCP/插件工具（400+ 个，工具 schema
 * 约 15 万 token）。本地 Qwen3.5-4B / DeepSeek-R1-8B 的上下文远小于此。
 *
 * 对使用 local-ollama 的会话，本插件：
 * - 只保留 DSH 作用域内的内置工具（bash、文件、Web、skill、子代理等）；
 * - 额外提供 local_tools_search / use / clear 三个元工具，让模型按需检索并启用
 *   少量全局插件工具（默认最多 4 个、schema 总预算约 16000 字符），启用后下一
 *   步生效；
 * - 切回云端模型时自动解除限制，并移除本地专用指引。
 */

export const inject = ['agents', 'tools']

const LOCAL_PROVIDER = 'local-ollama'
const META_TOOL_NAMES = ['local_tools_search', 'local_tools_use', 'local_tools_clear']
const MAX_ENABLED_TOOLS = 4
const MAX_SCHEMA_CHARS = 16000
const GUIDANCE_SECTION = 'local-model-tools:guidance'

// 本地模型只保留这套核心内置工具，避免 subagent / workflow / schedule / office
// 等大量 schema 继续占用本来就不宽裕的上下文。需要其他能力时切回云端模型。
const CORE_TOOL_NAMES = [
  'ask_user_question', 'bash', 'edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output',
  'read', 'read_image', 'write', 'skill', 'todo_write', 'web_search', 'web_fetch', 'present',
]

function flatten(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function schemaChars(schema) {
  try {
    return JSON.stringify(schema ?? {}).length
  } catch {
    return 0
  }
}

function schemaTokens(schema) {
  return Math.max(1, Math.ceil(schemaChars(schema) / 4))
}

function groupOf(name) {
  if (name.startsWith('mcp__')) {
    const end = name.indexOf('__', 5)
    if (end > 5) return `${name.slice(0, end + 2)}*`
  }
  const first = name.indexOf('_')
  return `${first > 0 ? name.slice(0, first) : name}_*`
}

function formatNames(names) {
  return names.length === 0 ? 'none' : names.join(', ')
}

export function apply(ctx) {
  /** @type {Map<object, { selected: Set<string>, restriction?: () => void, key?: string, sectionOff?: () => void, sectionUnavailable?: boolean, release?: () => void }>} */
  const states = new Map()
  let refreshing = false
  let mutating = false

  const currentProvider = (agent) => {
    try {
      return agent.model.current()?.provider
    } catch {
      return undefined
    }
  }

  const guidanceText = (state) => [
    'Local model mode: you are running on a small CPU-only Ollama model with limited context. Only a core set of built-in tools is available: bash, file read/write/edit, glob/grep, web search/fetch, skill, todo, background jobs, ask_user_question, and present. Plugin/MCP tools and the heavier built-in tools (subagents, workflow, schedule, office, goals) are hidden.',
    `Enabled plugin tools: ${formatNames([...state.selected])}.`,
    'If a task needs a plugin or MCP capability, call local_tools_search first (an empty query lists tool groups), then local_tools_use with the exact tool names. Enabled tools appear from the next assistant step; at most 4 tools and about 16000 schema characters can be enabled at once. Call local_tools_clear when you no longer need them. Keep replies concise and use one or two tool calls per step; CPU generation is slow.',
  ].join('\n')

  const releaseRestriction = (state) => {
    if (state.restriction === undefined) return
    const release = state.restriction
    state.restriction = undefined
    state.key = undefined
    mutating = true
    try {
      release()
    } finally {
      mutating = false
    }
  }

  const applySelection = (agent, state, provider) => {
    if (provider !== LOCAL_PROVIDER) {
      releaseRestriction(state)
      if (state.sectionOff !== undefined) {
        state.sectionOff()
        state.sectionOff = undefined
      }
      return
    }

    if (state.sectionOff === undefined && state.sectionUnavailable !== true) {
      try {
        state.sectionOff = agent.ctx.systemPrompt.section({
          name: GUIDANCE_SECTION,
          order: 9500,
          text: () => guidanceText(state),
        })
      } catch (error) {
        state.sectionUnavailable = true
        ctx.logger.warn?.(
          `local-model-tools: cannot register prompt guidance: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    const globalNames = ctx.tools.definitions().map(definition => definition.name)
    const known = new Set(globalNames)
    for (const name of [...state.selected]) {
      if (!known.has(name)) state.selected.delete(name)
    }
    // 本地模型只保留核心内置工具 + 三个元工具 + 本次按需启用的插件工具。
    const allow = [...new Set([...state.coreTools, ...META_TOOL_NAMES, ...state.selected])].sort()
    const key = allow.join('\u0000')
    if (state.key === key) return
    releaseRestriction(state)
    state.key = key
    mutating = true
    try {
      state.restriction = agent.ctx.tools.restrict({ allow })
    } catch (error) {
      state.key = undefined
      throw error
    } finally {
      mutating = false
    }
  }

  const ensureState = (agent) => {
    let state = states.get(agent)
    if (state !== undefined) return state

    // 在第一次限制之前记录该 agent 实际可用的核心内置工具；不同 preset /
    // headless profile 提供的工具集合不同，不能把不存在的名字写进 allow。
    let coreTools = []
    try {
      const visible = new Set(agent.ctx.tools.definitions(agent).map(definition => definition.name))
      coreTools = CORE_TOOL_NAMES.filter(name => visible.has(name))
    } catch {
      coreTools = []
    }

    state = { selected: new Set(), coreTools }
    states.set(agent, state)
    state.release = agent.ctx.effect(() => () => {
      releaseRestriction(state)
      state.sectionOff?.()
      state.sectionOff = undefined
    }, 'local-model-tools')
    try {
      applySelection(agent, state, currentProvider(agent))
    } catch (error) {
      ctx.logger.warn?.(
        `local-model-tools: initial restriction failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return state
  }

  const uninstall = (agent) => {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    try {
      state.release?.()
    } catch (error) {
      ctx.logger.warn?.(
        `local-model-tools: cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const registerMetaTool = (definition) => {
    ctx.tools.register(definition, {
      when: ({ modelSelection }) => modelSelection.provider === LOCAL_PROVIDER,
    })
  }

  const renderText = (_args, value) => [{ type: 'text', text: value }]

  registerMetaTool(defineTool({
    name: 'local_tools_search',
    description: 'Search the hidden plugin/MCP tools in this DSH installation for one that fits the current task. Call this before claiming a plugin capability is unavailable. An empty query lists tool groups. It only searches; call local_tools_use to enable the tools you pick, because local models have a small context window.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Keywords such as "screenshot", "video export", or "libtv". Empty string lists available tool groups.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum number of matching tools to return (1-15, default 8).',
      },
    },
    output: { schema: { type: 'string' }, render: renderText },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) return 'local_tools_search needs an agent context.'
      const state = states.get(agent)
      const enabled = state === undefined ? [] : [...state.selected]
      const query = String(args.query ?? '').trim()
      const limit = Math.max(1, Math.min(15, Math.floor(args.limit ?? 8)))

      const schemas = ctx.tools.schemas().filter(schema => !META_TOOL_NAMES.includes(schema.name))

      if (query.length === 0) {
        const groups = new Map()
        for (const schema of schemas) {
          const group = groupOf(schema.name)
          groups.set(group, (groups.get(group) ?? 0) + 1)
        }
        const topGroups = [...groups.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 24)
          .map(([group, count]) => `- ${group} (${count})`)
        return [
          'Plugin/MCP tools are hidden in local-model mode to save context. Built-in tools (bash, file tools, web search/fetch, skills, todos, subagents, etc.) are available now without enabling.',
          `Enabled plugin tools: ${formatNames(enabled)}.`,
          `Hidden plugin/MCP groups (${groups.size}):`,
          ...topGroups,
          'Call local_tools_search with a non-empty query to find exact tool names, then enable up to 4 with local_tools_use.',
        ].join('\n')
      }

      const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
      const matches = []
      for (const schema of schemas) {
        const name = schema.name.toLowerCase()
        const description = String(schema.description ?? '').toLowerCase()
        let score = 0
        for (const term of terms) {
          if (name === term) score += 60
          else if (name.startsWith(term)) score += 24
          else if (name.includes(term)) score += 12
          if (description.includes(term)) score += 3
        }
        if (score > 0) matches.push({ schema, score })
      }
      matches.sort((a, b) => b.score - a.score || a.schema.name.localeCompare(b.schema.name))

      if (matches.length === 0) {
        return `No hidden plugin/MCP tool matches "${query}". Built-in tools are already available; try an empty query to list tool groups or a simpler keyword.`
      }

      const lines = [
        `Matches for "${query}" (showing ${Math.min(limit, matches.length)} of ${matches.length}). These are NOT enabled yet.`,
        'Built-in tools are already available and need no enabling.',
        ...matches.slice(0, limit).map(({ schema }, index) => {
          const mark = enabled.includes(schema.name) ? ' [enabled]' : ''
          return `${index + 1}. ${schema.name}${mark} (~${schemaTokens(schema)} tokens) — ${flatten(schema.description, 160)}`
        }),
        'Use local_tools_use with exact names to enable them (max 4 tools, ~16000 schema chars total).',
      ]
      return lines.join('\n')
    },
  }))

  registerMetaTool(defineTool({
    name: 'local_tools_use',
    description: 'Enable hidden plugin/MCP tools by exact name for this local-model session. Enabled tools become available from the next assistant step. At most 4 tools and about 16000 schema characters can be enabled at once; built-in tools are always available. Use local_tools_search first to find exact names, and local_tools_clear when done.',
    parameters: {
      names: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: 'Exact global tool names returned by local_tools_search.',
      },
      replace: {
        type: 'boolean',
        description: 'Replace the currently enabled plugin tools instead of adding to them.',
      },
    },
    output: { schema: { type: 'string' }, render: renderText },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) return 'local_tools_use needs an agent context.'
      const state = ensureState(agent)
      const schemas = new Map(ctx.tools.schemas().map(schema => [schema.name, schema]))
      const requested = [...new Set((args.names ?? []).map(name => String(name).trim()).filter(Boolean))]
      const meta = requested.filter(name => META_TOOL_NAMES.includes(name))
      const unknown = requested.filter(name => !schemas.has(name) || META_TOOL_NAMES.includes(name))
      if (meta.length > 0) {
        return `These helpers are always available and must not be enabled: ${meta.join(', ')}. Pass only hidden plugin/MCP tool names from local_tools_search, or an empty list to clear all.`
      }
      if (unknown.length > 0) {
        return `Cannot enable unknown or non-global tool(s): ${unknown.join(', ')}. Names must be exact global plugin/MCP tool names from local_tools_search; built-in tools such as bash, read, write, edit, glob, grep, and web_search are already available.`
      }
      if (requested.length === 0 && args.replace !== true) {
        return `No tool names supplied. Currently enabled plugin tools: ${formatNames([...state.selected])}.`
      }

      const current = [...state.selected].filter(name => schemas.has(name))
      const next = new Set(args.replace === true ? [] : current)
      for (const name of requested) next.add(name)

      if (next.size > MAX_ENABLED_TOOLS) {
        return `Not enabled: that would select ${next.size} plugin tools, but the local-model limit is ${MAX_ENABLED_TOOLS}. Currently enabled: ${formatNames(current)}. Remove some names, enable fewer at a time, or call local_tools_clear first.`
      }
      const chars = [...next].reduce((sum, name) => sum + schemaChars(schemas.get(name)), 0)
      if (chars > MAX_SCHEMA_CHARS) {
        return `Not enabled: those ${next.size} tool schemas total about ${chars} characters, over the ${MAX_SCHEMA_CHARS}-character budget (roughly ${Math.ceil(chars / 4)} tokens). Currently enabled: ${formatNames(current)}. Choose smaller/fewer tools.`
      }

      state.selected = next
      try {
        const provider = currentProvider(agent) ?? LOCAL_PROVIDER
        applySelection(agent, state, provider)
      } catch (error) {
        return `Could not update tool visibility: ${error instanceof Error ? error.message : String(error)}`
      }

      return [
        `Enabled plugin tools for the next assistant step: ${formatNames(requested)}.`,
        `Currently enabled (${next.size}/${MAX_ENABLED_TOOLS}, about ${Math.ceil(chars / 4)} tokens): ${formatNames([...next])}.`,
        'They become callable from the next assistant step, not this one. Built-in tools remain available. Use local_tools_clear when done to free context.',
      ].join('\n')
    },
  }))

  registerMetaTool(defineTool({
    name: 'local_tools_clear',
    description: 'Disable all plugin/MCP tools previously enabled for this local-model session, returning to built-in tools only. Enabled plugin tools will be removed from the next assistant step.',
    parameters: {},
    output: { schema: { type: 'string' }, render: renderText },
    async execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) return 'local_tools_clear needs an agent context.'
      const state = states.get(agent)
      if (state !== undefined) {
        state.selected.clear()
        try {
          applySelection(agent, state, currentProvider(agent) ?? LOCAL_PROVIDER)
        } catch (error) {
          return `Could not update tool visibility: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      return 'All plugin/MCP tools enabled for this local session have been cleared. Built-in tools remain available.'
    },
  }))

  try {
    for (const agent of ctx.agents.list()) ensureState(agent)
  } catch (error) {
    ctx.logger.warn?.(
      `local-model-tools: could not scan agents: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      ensureState(agent)
    } catch (error) {
      ctx.logger.warn?.(
        `local-model-tools: install failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    uninstall(agent)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    try {
      const state = ensureState(agent)
      applySelection(agent, state, event.data?.provider)
    } catch (error) {
      ctx.logger.warn?.(
        `local-model-tools: model switch failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })

  // MCP 服务器重连或插件启停会改变全局工具列表；已限制的本地会话需要
  // 把新出现的全局工具也挡住/或恢复已卸载的可见性。
  ctx.on('tools/change', () => {
    if (refreshing || mutating) return
    refreshing = true
    try {
      for (const [agent, state] of [...states]) {
        const provider = currentProvider(agent)
        if (provider !== LOCAL_PROVIDER) continue
        try {
          applySelection(agent, state, provider)
        } catch (error) {
          ctx.logger.warn?.(
            `local-model-tools: refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    } finally {
      refreshing = false
    }
  })

  ctx.effect(() => () => {
    for (const agent of [...states.keys()]) uninstall(agent)
  }, 'local-model-tools')
}
