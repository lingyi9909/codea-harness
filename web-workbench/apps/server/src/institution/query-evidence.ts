/**
 * 业务查询证据识别统一导出入口（R14-8 拆分后的兼容导出桶）。
 *
 * 原 898 行单文件已按职责拆分为四个独立模块，外部模块继续从本文件导入即可，避免改动扩散：
 * - query-evidence-policy.ts：工具分类与证据策略（QueryEvidencePolicy / classifyToolObservation 等）；
 * - query-script-output.ts：脚本 stdout 结构化输出提取、来源校验与截断/业务契约判定；
 * - query-script-evidence.ts：Shell/Python 查询脚本识别、复合命令执行分支与输出归属；
 * - query-evidence-accumulator.ts：多来源查询证据聚合与去重（ToolEvidenceAccumulator）；
 * - query-evidence-diagnostics.ts：七字段诊断结构、原因码目录与序列化/解析。
 *
 * 所有子模块均为纯内存计算，不访问 SQLite、文件系统或网络；脚本参数与 stdout 只在内存短暂用于
 * 成败判断，绝不进入诊断落库内容。
 */
export {
  TOOL_IGNORE_REASON,
  parseQueryEvidenceDiagnostics,
  serializeQueryEvidenceDiagnostics,
  type EvidenceSource,
  type IgnoredToolDiagnostic,
  type QueryEvidenceDiagnostics,
} from './query-evidence-diagnostics.ts';

export {
  assessScriptOutput,
  classifyShellQueryCommand,
  outputHasNonZeroExit,
  type ScriptOutputAssessment,
  type ScriptOutputKind,
} from './query-script-evidence.ts';

export {
  buildQueryEvidencePolicy,
  classifyToolObservation,
  defaultQueryEvidencePolicy,
  isSuccessfulToolStatus,
  observationFromNativeEvent,
  observationFromToolPart,
  safeToolName,
  textFromEventContent,
  type QueryEvidencePolicy,
  type QueryEvidencePolicyOverrides,
  type ToolClassification,
  type ToolObservation,
} from './query-evidence-policy.ts';

export {
  ToolEvidenceAccumulator,
  type QueryEvidenceSummary,
} from './query-evidence-accumulator.ts';
