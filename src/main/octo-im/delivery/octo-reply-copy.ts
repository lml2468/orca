// Localized Chinese diagnostic copy for Octo IM across pre-admission refusals, prompt fallbacks, and 13 failure categories.
import type {
  JournalConnectorReplyFill,
  JournalConnectorReplyOutcome
} from '../../../shared/agent-session/journal/journal-connector-reply'
import type {
  ConnectorFailure,
  ConnectorFailureCategory
} from '../../../shared/connectors/connector-cloud-contract'

const RETRYABLE_FAILURE_CATEGORIES: ReadonlySet<ConnectorFailureCategory> = new Set([
  'network_or_service',
  'process_exited',
  'signed_out',
  'usage_limit',
  'not_set_up',
  'model_unavailable',
  'folder_missing',
  'agent_error'
])

export function isRetryableOctoTurnOutcome(
  outcome: JournalConnectorReplyOutcome,
  failure?: ConnectorFailure
): boolean {
  if (outcome === 'interrupted') {
    return true
  }
  if (outcome === 'failed') {
    return RETRYABLE_FAILURE_CATEGORIES.has(failure?.category ?? 'agent_error')
  }
  return false
}

function agentLabel(failure?: ConnectorFailure): string {
  const name = failure?.agentName?.trim()
  return name || 'Agent'
}

function formatUsageResetDetail(failure?: ConnectorFailure): string {
  const resetsAt = failure?.usageLimit?.resetsAt
  if (!resetsAt || !Number.isFinite(resetsAt)) {
    return ''
  }
  try {
    const formatted = new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(failure?.timeZone ? { timeZone: failure.timeZone } : {})
    }).format(new Date(resetsAt))
    return `（预计 ${formatted} 恢复）`
  } catch {
    return ''
  }
}

export function formatOctoFailureShortSummary(failure?: ConnectorFailure): string {
  const agent = agentLabel(failure)
  switch (failure?.category ?? 'agent_error') {
    case 'network_or_service':
      return `${agent} 连接上游模型服务超时或网络中断`
    case 'signed_out':
      return `${agent} 登录态已失效，需重新登录`
    case 'usage_limit':
      return `已达 ${agent} 使用额度或速率上限`
    case 'context_full':
      return '会话上下文已满，需压缩或重置'
    case 'model_unavailable':
      return '所选模型当前不可用或参数有误'
    case 'not_set_up':
      return `${agent} 运行环境未配置就绪`
    case 'folder_missing':
      return 'Bot 绑定的工作区目录不存在'
    case 'session_busy_or_locked':
      return '会话正被其他终端占用或队列已满'
    case 'attachment_rejected':
      return '消息中的图片或附件格式/大小超限'
    case 'safety_or_policy':
      return '请求触发安全策略或宿主权限限制'
    case 'process_exited':
      return `${agent} 进程意外退出`
    case 'unconfirmed':
      return '消息投递状态未确认，未自动重发'
    case 'agent_error':
      return `${agent} 执行时遇到内部错误`
  }
}

export function formatOctoFailureCopy(
  failure: ConnectorFailure | undefined,
  options: { isOwnerDm: boolean; hasRetryButton?: boolean }
): string {
  const agent = agentLabel(failure)
  const { isOwnerDm, hasRetryButton } = options
  const retryHint = hasRetryButton ? '点击下方“重试本轮”' : '重新发送消息重试'
  const resetDetail = formatUsageResetDetail(failure)
  switch (failure?.category ?? 'agent_error') {
    case 'network_or_service':
      return isOwnerDm
        ? `${agent} 连接上游模型服务时发生网络中断或流超时（如 SSE 连接断开）。可${retryHint}；若频繁出现，请检查本机代理空闲超时或在 Orca 中执行 /compact 压缩长会话。`
        : `${agent} 连接上游模型服务超时或网络波动导致本轮中断，请${retryHint}或稍后再试。`
    case 'signed_out':
      return isOwnerDm
        ? `${agent} 当前未登录或登录凭证已过期。请在 Orca「设置 → 账号」或本机终端完成 ${agent} 登录后${hasRetryButton ? '点击下方“重试本轮”' : '重新发送'}。`
        : `该 Bot 的 ${agent} 账号登录态已失效，请联系 Bot 管理员在 Orca 中重新登录后${hasRetryButton ? '点击重试' : '再试'}。`
    case 'usage_limit':
      return isOwnerDm
        ? `${agent} 已达到使用额度或速率上限${resetDetail}。请待额度恢复或在 Orca 中切换账号/模型后${hasRetryButton ? '点击重试' : '再试'}。`
        : `${agent} 当前已达到使用额度或速率上限${resetDetail}，请稍后再试。`
    case 'context_full':
      return isOwnerDm
        ? '当前会话上下文已达长度上限且无法自动压缩。请在 Orca 中打开该会话执行 /compact，或重新新建会话后再试。'
        : '当前频道关联的会话上下文已满，请联系 Bot 管理员在 Orca 中压缩或重置会话后再试。'
    case 'model_unavailable':
      return isOwnerDm
        ? `${agent} 当前配置的模型不可用或参数有误。请在 Orca 的 Bot 设置中更换可用模型后${hasRetryButton ? '点击重试' : '重发'}。`
        : `Bot 当前配置的模型暂不可用，请联系管理员在 Orca 中调整模型设置后${hasRetryButton ? '点击重试' : '再试'}。`
    case 'not_set_up':
      return isOwnerDm
        ? `${agent} 运行环境未就绪（CLI 未安装或账号/Hook 配置缺失）。请在 Orca「设置 → 智能体」中检查修复后${hasRetryButton ? '点击重试' : '再试'}。`
        : `Bot 的 ${agent} 运行环境未就绪，请联系管理员在 Orca 中检查环境配置。`
    case 'folder_missing':
      return isOwnerDm
        ? `该 Bot 绑定的本地工作区目录不存在（可能已被移动或删除），请在 Orca 中恢复目录后${hasRetryButton ? '点击重试' : '重发'}。`
        : 'Bot 的工作区目录不可用，请联系管理员在 Orca 中检查工作区状态。'
    case 'session_busy_or_locked':
      return isOwnerDm
        ? '该会话正在其他终端窗口中运行，或等待队列已满，暂时无法接收新消息。请关闭冲突终端或稍后重新发送。'
        : 'Bot 当前会话正忙或排队已满，请稍后重新发送。'
    case 'attachment_rejected':
      return isOwnerDm
        ? `消息中包含的图片或附件无法处理（文件过大、数量超限或格式不受 ${agent} 支持），请调整附件后重新发送。`
        : '消息中的图片或附件超出限制或格式不支持，请调整后重新发送。'
    case 'safety_or_policy':
      return isOwnerDm
        ? `本轮请求被 ${agent} 安全策略或宿主权限限制拦截而中止，请调整提问内容或在 Orca 中查看详情。`
        : '本轮请求触发安全或权限策略限制未能完成，请调整提问内容后重新发送。'
    case 'process_exited':
      return isOwnerDm
        ? `${agent} 进程在生成回复过程中意外退出，可直接${retryHint}以自动拉起并恢复会话。`
        : `${agent} 服务进程异常中断，可${retryHint}恢复执行。`
    case 'unconfirmed':
      return isOwnerDm
        ? `未能确认消息是否成功送达 ${agent}（未自动重发以避免重复执行），请先检查结果后按需重新发送。`
        : '未能确认消息是否成功执行，请先检查结果后按需重新发送。'
    case 'agent_error':
      return isOwnerDm
        ? `${agent} 执行本轮请求时遇到内部错误未能生成回复，可${retryHint}或在 Orca 中打开该会话查看详细报错。`
        : `${agent} 处理请求时遇到错误未能完成回复，可${retryHint}或联系管理员在 Orca 中查看详情。`
  }
}

export function formatOctoRefusalCopy(
  reason: string,
  failure: ConnectorFailure | undefined,
  isOwnerDm: boolean
): string {
  switch (reason) {
    case 'bot_paused':
      return '该 Bot 当前已在 Orca 中暂停，暂时无法处理消息。'
    case 'bot_not_found':
      return '未在 Orca 中找到对应的 Bot（可能已被移除或未启用 Bots 功能）。'
    case 'disk_full':
      return isOwnerDm
        ? '运行 Orca 的设备磁盘空间不足，消息未能入队，请清理磁盘空间后重试。'
        : 'Bot 所在运行设备存储空间不足，请联系管理员处理后再试。'
    case 'unsupported_agent':
      return '当前 Bot 配置的 Agent 类型暂不支持处理频道对话，请在 Orca 中更换 Agent。'
    case 'conversation_cancelled':
      return '该消息在启动前已被停止操作取消，如需继续请重新发送。'
    default:
      return failure
        ? formatOctoFailureCopy(failure, { isOwnerDm, hasRetryButton: false })
        : 'Orca 暂时无法启动该会话，请稍后重试或在 Orca 中查看状态。'
  }
}

export function formatOctoPromptFallbackCopy(input: {
  kind: 'secret' | 'approval' | 'question' | 'unsupported'
  tool?: string
  summary?: string
}): string {
  if (input.kind === 'secret') {
    return '本轮执行需要输入敏感凭据，出于安全保护无法在 IM 中收集，请前往 Orca 会话窗口完成输入。'
  }
  if (input.kind === 'approval') {
    const label = input.tool ? `（${input.tool}）` : ''
    return `本轮执行正在等待工具权限审批${label}，请前往 Orca 会话窗口批准后继续。`
  }
  const detail = input.summary ? `\n\n${input.summary}\n\n` : '，'
  return `本轮执行需要补充确认信息${detail}请前往 Orca 会话窗口确认，或直接发送消息说明。`
}

export function formatOctoOutboxReplyCopy(
  fill: Pick<JournalConnectorReplyFill, 'outcome' | 'prose' | 'failure' | 'toolsRan'>,
  options: { isOwnerDm: boolean; hasRetryButton?: boolean }
): string | null {
  switch (fill.outcome) {
    case 'answered': {
      const prose = fill.prose?.trim()
      return prose || '本轮处理已完成，但未输出文字回复。如需详细结果请追问或在 Orca 中查看。'
    }
    case 'no_answer':
      return fill.toolsRan
        ? '模型已完成工具调用但未输出总结回复。部分操作可能已生效，请先确认结果后再决定是否重新发送。'
        : '模型本轮执行结束但未生成回复内容（自动重试后仍为空），请重新发送或换种方式描述。'
    case 'interrupted':
      return options.hasRetryButton
        ? '本轮执行在完成前被中断（例如 Orca 客户端退出、重启或连接断开），可直接点击下方“重试本轮”恢复执行。'
        : '本轮执行在完成前被中断（例如 Orca 客户端退出、重启或连接断开），请重新发送消息以继续。'
    case 'cancelled':
      return '本轮执行已停止。如需继续请重新发送消息。'
    case 'withdrawn':
      return '该排队消息在开始执行前已在 Orca 中被撤回。'
    case 'cleared':
      return '该会话上下文已在 Orca 中被清空，本条请求未完成回复，请重新发送。'
    case 'not_found':
      return '原会话已在 Orca 中被关闭或删除，请重新发送消息以开启新会话。'
    case 'failed':
      return formatOctoFailureCopy(fill.failure, options)
    case 'quiet':
    case 'unattributed':
    case 'stop_covered':
      return null
  }
}
