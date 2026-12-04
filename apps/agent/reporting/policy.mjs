// 统一作者运行限额与公开失败原因；不按金额停止，也不公开原始异常。
export const RUN_LIMITS = Object.freeze({
  maxCalls: 32,
  timeoutSeconds: 1200,
  maxOutputTokens: 32768,
  maxToolCallsPerRound: 8,
  maxReadOnlyRounds: 8,
  maxRepeatedReads: 3,
  maxToolErrorRounds: 3,
});

const FAILURES = Object.freeze({
  REPORT_NO_PROGRESS: '作者连续多轮未保存新的正文或分析记录，已停止并保留现有文件。',
  REPORT_REPEATED_READ: '作者反复读取相同材料且没有写作进展，已停止并保留运行记录。',
  REPORT_TOOL_ERRORS: '作者连续多轮工具执行出错，已停止并保留失败记录。',
  REPORT_TOOL_LIMIT: '单轮工具调用超过运行限制，已停止，未执行本轮工具。',
  REPORT_CALL_LIMIT: '已达到模型请求次数上限，报告尚未提交，现有文件已保留。',
  REPORT_TIMEOUT: '报告生成达到时间上限，已停止并保留现有文件。',
  REPORT_OUTPUT_LIMIT: '模型单次输出达到上限，未执行截断的工具调用，现有文件已保留。',
  REPORT_CONTEXT_LIMIT: '固定事实、作者记录和最近工具结果超出上下文容量，已停止，未删减事实。',
  REPORT_NOT_SUBMITTED: '模型结束但尚未正式提交报告，现有文件和运行记录已保留。',
  REPORT_MODEL_FAILED: '模型请求失败，原始记录已保留，未自动重试。',
  REPORT_MODEL_PAYMENT_REQUIRED: '模型服务返回账户余额不足（HTTP 402），已停止并保留现有稿件；未自动重试。',
  REPORT_USAGE_UNKNOWN: "模型用量记录不完整，费用为未知，已停止且未自动重发请求。",
});

export function failureSummary(code) {
  return Object.hasOwn(FAILURES, code ?? '') ? FAILURES[code] : '报告生成未完成，现有文件和失败记录已保留。';
}

export class ReportRunError extends Error {
  constructor(code) { super(failureSummary(code)); this.code = code; }
}
