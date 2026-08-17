import { createUserMessage } from '@deepseek-ai/dsh-llm'

/**
 * dsh-plugin-offpeak — defer peak-hour tasks to DeepSeek's off-peak billing window.
 *
 * DeepSeek API bills peak hours (Beijing 9:00–12:00, 14:00–18:00 as of 2026-08)
 * at 2x the off-peak price. This plugin intercepts every turn a human starts
 * during a peak window — before any model tokens are spent — and asks whether
 * to defer it. Deferred messages are re-delivered as one merged follow-up turn
 * at the start of the next off-peak window. Turns started off-peak run
 * untouched.
 *
 * Interception happens on the `agent/pre-step` waterfall: rejecting the first
 * claim closes a turn with zero steps, so a deferred task costs nothing and
 * still leaves an auditable turn in the session log. After deferring, a
 * plugin-sourced `user/message` notice is appended inside the still-open turn
 * so the conversation shows what happened; `/offpeak` lists the queue.
 */

export const name = 'offpeak'
export const inject = ['userQuestions']

const DEFAULT_PEAK_WINDOWS = ['09:00-12:00', '14:00-18:00']
const DEFAULT_TIME_ZONE = 'Asia/Shanghai'
// Fire slightly past the boundary so the provider clock has certainly rolled over.
const BOUNDARY_MARGIN_MS = 30_000

/** Parse 'HH:MM-HH:MM' into [startMinute, endMinute); rejects cross-midnight windows. */
function parseWindow(spec) {
  const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(spec)
  if (!match) throw new Error(`offpeak: bad peak window "${spec}", expected "HH:MM-HH:MM"`)
  const start = Number(match[1]) * 60 + Number(match[2])
  const end = Number(match[3]) * 60 + Number(match[4])
  if (start >= end || end > 1440) throw new Error(`offpeak: peak window "${spec}" must satisfy start < end within one day`)
  return [start, end]
}

/** Current minute-of-day in the configured time zone. */
function minuteOfDay(timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date())
  const get = (type) => Number(parts.find((p) => p.type === type)?.value)
  return get('hour') * 60 + get('minute')
}

const fmt = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

/** First text-block excerpt of a message, for queue listings. */
function excerpt(message, max = 60) {
  const text = message.content.find((b) => b.type === 'text')?.text ?? '(非文本内容)'
  const oneLine = text.replaceAll('\n', ' ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`
}

export function apply(ctx, config = {}) {
  const timeZone = config.timeZone ?? DEFAULT_TIME_ZONE
  const windows = (config.peakWindows ?? DEFAULT_PEAK_WINDOWS).map(parseWindow)
  const logger = ctx.logger ?? console

  /** The peak window containing this minute, or undefined when off-peak. */
  const peakWindowAt = (min) => windows.find(([start, end]) => min >= start && min < end)

  // agent id -> { agent, tasks: UserMessage[], timer, deliverAtMin }
  const pending = new Map()

  ctx.effect(() => () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      logger.warn(`offpeak: plugin unloading with ${entry.tasks.length} deferred task(s) for agent "${entry.agent.id}" — they will not be delivered`)
    }
    pending.clear()
  })

  /**
   * Append a plugin-sourced notice into the session transcript. Callable only
   * while a turn is open (session events must sit inside a turn); the pre-step
   * listener qualifies. Failure is contained: the notice is cosmetic.
   */
  function notice(agent, text) {
    try {
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'plugin', plugin: 'offpeak' },
      }), { surfaceOp: 'append' })
    } catch (error) {
      logger.warn(`offpeak: could not append notice to session "${agent.id}": ${String(error)}`)
    }
  }

  function deliver(agentId) {
    const entry = pending.get(agentId)
    pending.delete(agentId)
    if (!entry) return
    try {
      const header = {
        type: 'text',
        text: `[offpeak] 已进入空闲计费时段，以下 ${entry.tasks.length} 个高峰时段延迟的任务现在开始执行。`
          + (entry.tasks.length > 1 ? '如果任务相互独立，可使用 subagent 并行处理。' : ''),
      }
      const blocks = entry.tasks.flatMap((task, index) => [
        ...(entry.tasks.length > 1 ? [{ type: 'text', text: `── 延迟任务 ${index + 1}/${entry.tasks.length} ──` }] : []),
        ...task.content,
      ])
      entry.agent.followup(createUserMessage({
        content: [header, ...blocks],
        source: { kind: 'plugin', plugin: 'offpeak' },
      }))
      logger.info(`offpeak: delivered ${entry.tasks.length} deferred task(s) to agent "${entry.agent.id}"`)
    } catch (error) {
      logger.warn(`offpeak: failed to deliver deferred tasks to agent "${entry.agent.id}": ${String(error)}`)
    }
  }

  /** Queue the messages; one merged delivery per agent at the window end. */
  function defer(agent, userMessages, offpeakStartMin) {
    const existing = pending.get(agent.id)
    if (existing) {
      existing.tasks.push(...userMessages)
      return existing.tasks.length
    }
    const nowMin = minuteOfDay(timeZone)
    const delayMs = ((offpeakStartMin - nowMin + 1440) % 1440) * 60_000 + BOUNDARY_MARGIN_MS
    const timer = setTimeout(() => deliver(agent.id), delayMs)
    pending.set(agent.id, { agent, tasks: [...userMessages], timer, deliverAtMin: offpeakStartMin })
    return userMessages.length
  }

  ctx.on('agent/pre-step', async function (payload, next) {
    const { agent, messages, step, signal } = payload

    // Only gate the first step of a turn: never interrupt a running tool loop.
    if (step > 1) return next()
    // Subagent turns are the parent's business; gate only root agents.
    if (agent.session.header.origin === 'subagent') return next()
    // Gate only turns a human started; plugin-injected batches (schedule
    // reminders, our own deliveries, skill catalogs) pass through.
    const userMessages = messages.filter((m) => m.source.kind === 'user')
    if (userMessages.length === 0) return next()

    const window = peakWindowAt(minuteOfDay(timeZone))
    if (!window) return next()
    const offpeakStart = window[1]
    const queued = pending.get(agent.id)?.tasks.length ?? 0

    let answer
    try {
      answer = await ctx.userQuestions.ask({
        agent,
        signal,
        questions: [{
          id: 'offpeak-defer',
          header: '错峰计费',
          question: `当前是 DeepSeek 高峰计费时段（${fmt(window[0])}–${fmt(window[1])}，价格为空闲时段 2 倍）。是否延迟到 ${fmt(offpeakStart)} 之后的空闲时段自动执行？`
            + (queued > 0 ? `（本会话已有 ${queued} 个延迟任务排队）` : ''),
          options: [
            { label: '延迟到空闲时段', description: `任务将在 ${fmt(offpeakStart)} 自动开始执行（需保持 dsh 进程运行），/offpeak 可查看队列` },
            { label: '立即执行', description: '接受高峰价格，现在就跑' },
          ],
        }],
      })
    } catch (error) {
      // No UI provider (e.g. headless) or the ask failed: billing optimization
      // must never block the product — run now and say so.
      logger.warn(`offpeak: could not ask the user (${String(error)}); running at peak price`)
      return next()
    }

    const selected = answer?.answers?.find((a) => a.id === 'offpeak-defer')?.selected ?? []
    if (!selected.includes('延迟到空闲时段')) return next()

    const total = defer(agent, userMessages, offpeakStart)
    notice(agent, `⏸ [offpeak] 任务已延迟：将于 ${fmt(offpeakStart)} 自动执行（本会话队列共 ${total} 个任务，输入 /offpeak 查看）。保持 dsh 进程运行即可，无需人工干预。`)
    logger.info(`offpeak: deferred ${userMessages.length} message(s) for agent "${agent.id}" until ${fmt(offpeakStart)} (${timeZone})`)
    return { kind: 'reject' }
  })

  // `/offpeak` slash command: inspect this session's deferred queue (soft
  // dependency — registered only where a command adapter is composed).
  ctx.inject(['commands'], (ctx) => {
    ctx.commands.register({
      name: 'offpeak',
      description: 'view deferred off-peak task queue',
      handler: (invocation) => {
        const entry = pending.get(invocation.agent.id)
        const others = [...pending.values()].filter((e) => e.agent.id !== invocation.agent.id)
        const othersLine = others.length > 0
          ? `\n其他会话另有 ${others.reduce((n, e) => n + e.tasks.length, 0)} 个任务排队。`
          : ''
        if (!entry) {
          return { kind: 'success', text: `当前会话没有延迟任务。${othersLine}` }
        }
        const lines = entry.tasks.map((task, index) => `${index + 1}. ${excerpt(task)}`)
        return {
          kind: 'success',
          text: `本会话有 ${entry.tasks.length} 个延迟任务，将于 ${fmt(entry.deliverAtMin)}（${timeZone}）合并投递：\n${lines.join('\n')}${othersLine}`,
        }
      },
    })
  })

  console.log(`[offpeak] active — peak windows ${windows.map(([s, e]) => `${fmt(s)}-${fmt(e)}`).join(', ')} (${timeZone})`)
}
