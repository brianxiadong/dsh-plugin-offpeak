import { createUserMessage } from '@deepseek-ai/dsh-llm'

/**
 * dsh-plugin-offpeak — defer peak-hour tasks to DeepSeek's off-peak billing window.
 *
 * DeepSeek API bills peak hours (Beijing 9:00–12:00, 14:00–18:00 as of 2026-08)
 * at 2x the off-peak price. This plugin intercepts every turn a human starts
 * during a peak window — before any model tokens are spent — and asks whether
 * to defer it. Deferred messages are re-delivered as a normal follow-up turn
 * at the start of the next off-peak window. Turns started off-peak run
 * untouched.
 *
 * Interception happens on the `agent/pre-step` waterfall: rejecting the first
 * claim closes a turn with zero steps, so a deferred task costs nothing and
 * still leaves an auditable turn in the session log.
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

export function apply(ctx, config = {}) {
  const timeZone = config.timeZone ?? DEFAULT_TIME_ZONE
  const windows = (config.peakWindows ?? DEFAULT_PEAK_WINDOWS).map(parseWindow)
  const logger = ctx.logger ?? console

  /** The peak window containing this minute, or undefined when off-peak. */
  const peakWindowAt = (min) => windows.find(([start, end]) => min >= start && min < end)

  // agent id -> { agent, texts: UserMessage[], timer }
  const pending = new Map()

  ctx.effect(() => () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      logger.warn(`offpeak: plugin unloading with ${entry.texts.length} deferred message(s) for agent "${entry.agent.id}" — they will not be delivered`)
    }
    pending.clear()
  })

  function deliver(agentId) {
    const entry = pending.get(agentId)
    pending.delete(agentId)
    if (!entry) return
    try {
      entry.texts.forEach((original, index) => {
        const framing = index === 0
          ? [{ type: 'text', text: '[offpeak] 以下任务在高峰时段被延迟，现已进入空闲计费时段，自动开始执行：' }]
          : []
        entry.agent.followup(createUserMessage({
          content: [...framing, ...original.content],
          source: { kind: 'plugin', plugin: 'offpeak' },
        }))
      })
      logger.info(`offpeak: delivered ${entry.texts.length} deferred message(s) to agent "${entry.agent.id}"`)
    } catch (error) {
      logger.warn(`offpeak: failed to deliver deferred messages to agent "${entry.agent.id}": ${String(error)}`)
    }
  }

  function defer(agent, userMessages, offpeakStartMin) {
    const existing = pending.get(agent.id)
    if (existing) {
      existing.texts.push(...userMessages)
      return
    }
    const nowMin = minuteOfDay(timeZone)
    const delayMs = ((offpeakStartMin - nowMin + 1440) % 1440) * 60_000 + BOUNDARY_MARGIN_MS
    const timer = setTimeout(() => deliver(agent.id), delayMs)
    pending.set(agent.id, { agent, texts: [...userMessages], timer })
  }

  ctx.on('agent/pre-step', async function (payload, next) {
    const { agent, messages, step, signal } = payload

    // Only gate the first step of a turn: never interrupt a running tool loop.
    if (step > 1) return next()
    // Subagent turns are the parent's business; gate only root agents.
    if (agent.session.header.origin === 'subagent') return next()
    // Gate only turns a human started; plugin-injected batches (schedule
    // reminders, our own re-deliveries, skill catalogs) pass through.
    const userMessages = messages.filter((m) => m.source.kind === 'user')
    if (userMessages.length === 0) return next()

    const window = peakWindowAt(minuteOfDay(timeZone))
    if (!window) return next()
    const offpeakStart = window[1]

    let answer
    try {
      answer = await ctx.userQuestions.ask({
        agent,
        signal,
        questions: [{
          id: 'offpeak-defer',
          header: '错峰计费',
          question: `当前是 DeepSeek 高峰计费时段（${fmt(window[0])}–${fmt(window[1])}，价格为空闲时段 2 倍）。是否延迟到 ${fmt(offpeakStart)} 之后的空闲时段自动执行？`,
          options: [
            { label: '延迟到空闲时段', description: `任务将在 ${fmt(offpeakStart)} 自动开始执行（需保持 dsh 进程运行）` },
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

    defer(agent, userMessages, offpeakStart)
    logger.info(`offpeak: deferred ${userMessages.length} message(s) for agent "${agent.id}" until ${fmt(offpeakStart)} (${timeZone})`)
    return { kind: 'reject' }
  })

  console.log(`[offpeak] active — peak windows ${windows.map(([s, e]) => `${fmt(s)}-${fmt(e)}`).join(', ')} (${timeZone})`)
}
