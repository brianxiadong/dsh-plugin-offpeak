# dsh-plugin-offpeak

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：根据 [DeepSeek API 错峰计费规则](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，高峰时段下达的任务先询问是否延迟，空闲时段自动执行，帮你把 token 花在半价窗口里。

## 行为

- **空闲时段**（默认高峰窗口之外的所有时间）：任务照常自动执行，插件不可见。
- **高峰时段**（默认北京时间 9:00–12:00、14:00–18:00，价格为空闲时段 2 倍）：在消耗任何 token **之前**拦截本轮任务，弹出选择：
  - **延迟到空闲时段** — 本轮直接关闭（日志留痕、零 token 消耗），会话中立即出现 `⏸ [offpeak] 任务已延迟…` 的确认消息；同会话多次延迟会累积进队列，在空闲窗口开始时**合并为一个轮次**投递；
  - **立即执行** — 接受高峰价格，正常执行。
- **`/offpeak` 命令**：随时查看本会话延迟队列（任务摘要 + 投递时间）及其他会话的排队数。

### 关于并行

dsh 的同一会话内轮次天然串行（Agent inbox 是唯一 FIFO），所以：

- **跨会话并行**：在多个会话里分别延迟任务，空闲窗口到点后各会话同时开跑；
- **会话内并行**：多个延迟任务合并投递时，框架消息会提示模型「相互独立的任务可用 subagent 并行处理」，由模型自行 fan-out。

实现上挂在 `agent/pre-step` waterfall 扩展点：只拦截人类发起的轮次首步（`step === 1` 且消息来源含 `kind: 'user'`），子 agent、schedule 提醒、插件注入的上下文一律放行，不会打断进行中的工具循环。

## 安装

一条命令（本包声明了 `dsh.bundle`，安装即自动挂载，无需手动改 patch）：

```sh
dsh plugin --profile web add -w "github:brianxiadong/dsh-plugin-offpeak"
```

重启 `dsh web`，启动日志出现 `[offpeak] active — peak windows …` 即生效。

本地开发时用路径安装：`dsh plugin --profile web add -w /path/to/dsh-plugin-offpeak`。

## 配置

在 `$DSH_HOME/profiles/web/cordis.patch.yml`（用户层，叠加在 bundle 层之上）中按 id 覆盖：

```yaml
- id: offpeak
  config:
    peakWindows: ['09:00-12:00', '14:00-18:00']  # 高峰窗口，HH:MM-HH:MM，不支持跨零点
    timeZone: Asia/Shanghai                       # 判定时区
```

计费规则如有调整，改 `peakWindows` 即可，无需改代码。

## 限制

- 延迟投递依赖**常驻的 dsh 进程**（dsh 的 schedule 子系统同样是 session-local 交付，没有冷会话调度器）；进程重启后未投递的延迟任务会丢失，插件卸载时会在日志中告警丢弃数量。
- 无 UI 提供方时（如 headless 模式）问不了人，插件**放行而非阻塞**（计费优化不应破坏产品），并记录一条警告。
- 时间判定以本机时钟换算目标时区，投递时刻比窗口边界晚 30 秒以规避时钟偏差；账单口径以 DeepSeek 服务端为准。

## License

MIT
