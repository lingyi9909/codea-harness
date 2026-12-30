/**
 * 业务查询证据识别统一导出入口。
 *
 * 按职责拆分为五个独立纯内存模块，外部模块继续从本文件导入即可，避免改动扩散：
 * - query-evidence-policy.ts：工具分类与证据策略（含 R16-2 配置化查询脚本字段契约）；
 * - query-script-output.ts：脚本 stdout 结构化输出提取、来源校验与截断/业务契约判定；
 * - query-script-evidence.ts：Shell/Python 查询脚本识别、复合命令执行分支与输出归属；
 * - query-evidence-accumulator.ts：按 callId 多来源聚合、防信息缺失覆盖与按调用明细；
 * - query-evidence-diagnostics.ts：七字段与按调用诊断结构、原因码目录及安全序列化。
 */
export {
  TOOL_IGNORE_REASON,
  parseQueryEvidenceDiagnostics,
  serializeQueryEvidenceDiagnostics,
  type EvidenceSource,
  type IgnoredToolDiagnostic,
  type QueryEvidenceDiagnostics,
  type QueryRecognitionSource,
  type QueryRecognitionStatus,
  type ToolCallDiagnostic,
  type ToolCallStatus,
} from './query-evidence-diagnostics.ts';

export {
  assessScriptOutput,
  classifyShellQueryCommand,
  outputHasNonZeroExit,
  type ConfiguredQueryScriptRule,
  type ScriptFieldContract,
  type ScriptFieldType,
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
