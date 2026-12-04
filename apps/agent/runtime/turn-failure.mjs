// 页面只使用固定中文提示。旧记录也从已有模型计时判断，不透传原始异常、地址或凭据。
export function publicFailureReason(turn) {
  if (turn?.status !== 'failed') return '';
  if (String(turn.error ?? '').startsWith('历史记录保存失败')) return '';
  if (turn.inputError)
    return '本轮问题与附件超出上下文容量，请拆分附件或缩短问题后重发；原始记录已保留。';
  if (turn.summaryModelUnavailable)
    return '摘要模型 DeepSeek V4.1 Flash 未配置。本次回答未完成，请联系维护人员配置模型。';

  // 只看最后一轮模型请求，避免把已经恢复的错误归到后续失败。
  const last = turn.timings?.models?.at(-1);
  const request = last?.requests?.at(-1);
  const describe = (reason, action) => `${reason}。${action}。`;
  if (request?.outcome === 'network_error')
    return request.error_kind === 'timeout'
      ? describe('模型请求超时', '请稍后再试或联系维护人员检查连接')
      : describe('连接模型服务失败', '请检查模型服务和网络连接后再试');
  const status = request?.status ?? Number(/^([45]\d\d)\s*:/.exec(turn.error ?? '')?.[1]);
  if (status === 402)
    return '模型服务余额不足，本次回答未完成。请补充所选模型的额度后再试。';
  if (status === 401 || status === 403)
    return describe('模型服务认证失败或访问被拒绝', '请联系维护人员检查模型配置和访问权限');
  if (status === 429)
    return describe('模型服务请求过于频繁', '请稍后再试');
  if (status >= 500 && status <= 599)
    return describe('模型服务暂时不可用', '请稍后再试或联系维护人员检查服务');
  if (status >= 400 && status <= 499)
    return describe('模型服务未接受请求', '请联系维护人员检查请求和模型配置');
  const context = Boolean(turn.contextError);
  if (last?.stop_reason === 'length' || turn.stopReason === 'length')
    return context
      ? '上下文摘要达到输出上限，整理未完成。记录已保留，请联系维护人员调整摘要设置后再试。'
      : '模型输出达到上限，本次回答未完成。请缩小问题范围后再试。';
  if (last?.stop_reason === 'error' || turn.stopReason === 'error')
    return describe('模型服务未正常完成响应', '请稍后再试或联系维护人员查看错误记录');
  return context
    ? '上下文整理未完成，具体原因未知。记录已保留，请联系维护人员查看错误记录。'
    : '';
}
