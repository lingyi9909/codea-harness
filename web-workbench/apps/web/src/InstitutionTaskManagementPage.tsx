/**
 * 接口任务管理主页面
 *
 * 职责：展示管理员任务列表、状态筛选、最终结论与多个管理子视图。
 * Java 研发阅读提示：useState 管理局部显示状态，useEffect 负责周期查询，不会因此重新执行模型。
 *
 * 以下为模块说明注释，不改变原有执行逻辑。
 */
/**
 * 「系统管理 → 接口任务管理」的页面入口。
 *
 * 与 Java MVC 最大的区别：React 组件同时描述「页面 UI」和「页面状态」。
 * 不要把 useState 中的变量理解成数据库数据；持久化状态仍由 C 的 SQLite 管理。
 *
 * 本页面负责权限态、筛选、自动刷新、任务详情；
 * 并发配置和按用户聚合拆在 InstitutionTaskOperations.tsx。
 */
import {useEffect,useRef,useState} from 'react';
import Markdown from 'react-markdown';
import {createDetailRefreshControl} from './institutionDetailRefresh.ts';
import {api,ApiError,type InstitutionAccessOverview,type InstitutionAdminTaskDetail,type InstitutionDecisionSummary,type InstitutionTaskPage,type InstitutionTaskLogPage,type InstitutionTaskStatus,type QueryEvidenceDiagnostics,type ToolCallDiagnostic} from './api/client.ts';
import {ProfileLogin} from './ProfileLogin.tsx';
import {InstitutionConcurrencyControl,InstitutionUserGroupsView} from './InstitutionTaskOperations.tsx';
import './institution-tasks.css';

// Record<状态, 文案>：用 TS 声明完整的枚举映射，类似 Java 的 Map<Enum,String>。
const statusLabels:Record<InstitutionTaskStatus,string>={
  QUEUED:'排队中',RUNNING:'执行中',SUCCEEDED:'已完成',FAILED:'执行失败',UNKNOWN:'状态未知',
};
const statuses:(InstitutionTaskStatus|'ALL')[]=['ALL','QUEUED','RUNNING','SUCCEEDED','FAILED','UNKNOWN'];
const formatTime=(value:string)=>new Date(value).toLocaleString('zh-CN',{
  timeZone:'Asia/Shanghai',hour12:false,year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',
});
const errorText=(e:unknown)=>e instanceof Error?e.message:'查询失败';
const active=(value:InstitutionTaskStatus)=>value==='QUEUED'||value==='RUNNING';
/** Server-reported terminal diagnostic codes: no guessing whether a job really ran. */
const taskFailureReason:Record<string,string>={
  PROCESS_RESTARTED:'服务重启时任务尚未完成；原任务不会自动重跑',
  SERVER_STOPPED:'工作台服务关闭时任务仍在执行或排队',
  INSTITUTION_EXECUTION_TIMEOUT:'等待原生执行结果超过 10 分钟',
  INSTITUTION_POLL_UNAVAILABLE:'OpenCode 状态接口连续连接失败；任务是否完成仍需核验',
  INSTITUTION_EXECUTION_UNAVAILABLE:'模型、执行环境或服务请求异常；请检查 OpenCode 连接',
  INSTITUTION_WORKER_UNEXPECTED:'任务执行调度出现未预期异常',
  INSTITUTION_NATIVE_EXECUTION_FAILED:'OpenCode 已明确返回执行失败',
  INSTITUTION_EXECUTION_INTERRUPTED:'原生执行被人工或外部中断，未得到完整排查结论',
  INSTITUTION_FORM_REQUIRED:'排查过程中需要人工填写表单，机构接口不能代填，已明确失败',
  INSTITUTION_PERMISSION_REQUIRED:'任务执行期间需要人工权限授权，已停止等待',
  INSTITUTION_BUSINESS_FAILED:'排查任务执行失败（如必要步骤失败或结构化排查状态返回失败）；失败任务不保存最终结论，请查看下方任务执行诊断与查询证据识别结果',
  INSTITUTION_BUSINESS_BLOCKED:'排查任务受阻（结构化排查状态明确返回受阻）；失败任务不保存最终结论，请查看下方任务执行诊断',
  INSTITUTION_INTERRUPT_UNVERIFIED:'已请求中断原生会话，但尚未确认其停止；保留占用等待重启对账',
  INSTITUTION_RESULT_UNVERIFIED:'Agent 执行结束但缺少有效查询证据或仅有阶段性回复，结论待核验',
  INSTITUTION_EMPTY_RESULT:'原生会话执行完毕，但没有返回有效结论',
  INSTITUTION_SESSION_MISMATCH:'原生执行会话的工作目录或权限与配置不一致，已拒绝执行',
  INSTITUTION_SKILL_NOT_CONFIGURED:'机构排查 Skill 尚未配置',
  INSTITUTION_SKILL_NOT_FOUND:'多次查询后，OpenCode 仍未发现配置的机构排查 Skill；请查看任务诊断记录',
  INSTITUTION_SKILL_AMBIGUOUS:'OpenCode 返回多个同名机构排查 Skill；请检查重复安装',
  INSTITUTION_SKILL_ID_INVALID:'匹配到的机构排查 Skill 缺少有效标识，无法安全调用',
  INSTITUTION_SKILL_DIRECTORY_MISMATCH:'OpenCode 返回的 Skill 目录与工作台配置目录不一致，请核对绑定目录',
  INSTITUTION_SKILL_CATALOG_UNAVAILABLE:'OpenCode 返回的 Skill 列表无效或暂时不可用',
  INSTITUTION_RECOVERY_EXPIRED:'任务超过 7 天保留期，恢复校验未通过',
  INSTITUTION_RECOVERY_DRIFT:'重启后关键配置与入队时不一致，为避免结果错配已拒绝继续',
  INSTITUTION_RECOVERY_UNVERIFIABLE:'服务重启后无法核验原执行是否送达或停止，按未知处理且不重放',
  INSTITUTION_MODEL_NOT_CONFIGURED:'没有可用的配置模型',
};
const diagnosticLabels:Record<string,string>={
  TASK_CREATED:'任务已提交',TASK_RUNNING:'领取执行任务',
  NATIVE_CONNECTING:'连接 OpenCode',NATIVE_CONNECTED:'OpenCode 已连接',
  SKILL_READY:'Skill 加载完成',MODEL_READY:'模型已选定',NATIVE_SESSION_CREATED:'执行会话已创建',
  SKILL_LOOKUP_RESULT:'Skill 列表匹配结果',SKILL_LOOKUP_RETRY:'重新查询 Skill 列表',
  SKILL_LOOKUP_RECOVERED:'Skill 列表查询已恢复',SKILL_LOOKUP_UNAVAILABLE:'Skill 列表无效',
  PROMPT_ACCEPTED:'模型请求已受理',NATIVE_EXECUTION_STARTED:'原生执行开始',
  NATIVE_EXECUTION_SUCCEEDED:'原生执行完成',NATIVE_EXECUTION_FAILED:'原生执行失败',
  NATIVE_EXECUTION_INTERRUPTED:'原生执行被中断',
  NATIVE_TOOL_CALLED:'开始工具调用',NATIVE_TOOL_SUCCEEDED:'工具调用完成',
  NATIVE_TOOL_FAILED:'工具调用失败',NATIVE_STEP_FAILED:'原生执行步骤失败',
  TASK_EXECUTION_ERROR:'任务执行异常',
  NATIVE_PERMISSION_ASKED:'原生权限待授权',
  STATUS_READ_RETRY:'状态查询重试',STATUS_READ_RECOVERED:'状态查询恢复',
  NATIVE_EVENT_STREAM_RECONNECT:'原生事件流断开重连',PERMISSION_REQUIRED:'执行权限不足',
  FORM_REQUIRED:'需要人工填写表单',BUSINESS_FAILED:'排查任务判定失败',BUSINESS_BLOCKED:'排查任务受阻',
  FINAL_RESULT_RECEIVED:'收到最终结论',RESULT_TRUNCATED:'最终结论已截断',EXECUTION_TIMEOUT:'原生执行等待超时',
  RESULT_EVIDENCE_MISSING:'业务查询证据缺失',RESULT_EVIDENCE_RECHECK:'业务查询证据复核',
  QUERY_EVIDENCE_DIAGNOSTIC:'业务查询证据识别诊断',
  TASK_SUCCEEDED:'任务完成',TASK_FAILED:'任务失败',TASK_UNKNOWN:'执行结果待核验',
  TASK_RESTARTED:'服务重启时任务未完成',TASK_STOPPED:'服务关闭时任务未完成',
};
const failureCategories:Record<string,string>={
  TIMEOUT:'执行超时',NETWORK:'网络连接',AUTH:'身份验证',PERMISSION:'权限不足',
  MCP:'MCP 服务',SQL:'数据库 / SQL',TOOL_MISSING:'工具缺失',
  EXECUTION:'原生执行异常',UNKNOWN:'原因未识别',
};
const failureOrigin:Record<string,string>={
  'native-event':'OpenCode 原生事件',
  'session-snapshot':'OpenCode 会话快照',
  worker:'工作台任务调度',
};
const describeTaskFailure=(code:string)=>taskFailureReason[code]||
  (code.startsWith('OPENCODE_HTTP_')?'OpenCode 接口返回 HTTP '+code.slice('OPENCODE_HTTP_'.length):
  '请检查工作台后端异常日志和 OpenCode Session');
// 通过 URL query 切换子视图：?view=users / ?view=access / 默认任务列表。
const evidenceSourceLabels:Record<string,string>={
  EVENT:'原生事件流（主会话）',SNAPSHOT:'主会话消息快照',SUBAGENT:'Subagent 子会话（已核验归属）',
};
const ignoredToolReasonLabels:Record<string,string>={
  PREPARATION_ONLY:'准备类工具（Skill 加载、文件读取、目录列表等），不属于业务数据查询',
  NON_QUERY_TOOL:'文件写入或修改类工具，不属于业务查询',
  DIRECTORY_OR_FILE_READ:'普通目录查看或文件读取命令，不属于业务数据查询',
  QUERY_SCRIPT_NOT_RECOGNIZED:'Shell 命令未命中已识别的 Python 查询脚本或已配置查询命令',
  SCRIPT_HELP_ONLY:'仅查看脚本帮助信息，未实际执行查询',
  QUERY_SCRIPT_EXECUTION_FAILED:'脚本输出契约报告失败（Traceback 或 status:failed/error、success:false、ok:false 信封），即使进程退出码为 0 也不采纳；业务明细里的交易失败记录不受影响',
  QUERY_SCRIPT_NO_OUTPUT:'查询脚本未返回任何内容（进程退出码为 0 也不能仅凭脚本名认定查询成功）',
  QUERY_SCRIPT_PROGRESS_ONLY:'仅返回脚本启动、连接、初始化等运行过程信息，或声明 queryExecuted:false，未取得业务查询结果',
  QUERY_SCRIPT_OUTPUT_UNVERIFIED:'脚本有非空输出但无法正向确认属于有效查询结果（非明确成功契约或业务数据），不采纳',
  QUERY_OUTPUT_TRUNCATED:'查询脚本输出被截断且末尾未能确认完整结果契约，无法完整核验',
  QUERY_COMMAND_BRANCH_UNCERTAIN:'复合命令存在条件分支（如 || 短路、多段 && 条件链或兜底命令），无法确认查询脚本已实际执行，不凭命令文本认定成功',
  QUERY_COMMAND_OUTPUT_AMBIGUOUS:'复合命令包含多个独立执行步骤，无法确认查询结果所属脚本，禁止将其他脚本的成功输出归属给查询脚本',
  TOOL_FAILED:'工具或命令执行失败（工具状态为失败，或进程返回非零退出码）',
  TOOL_NOT_COMPLETED:'工具已调用但尚未完成执行',
  REQUIRED_STEP_FAILED:'显式配置的后续必要步骤脚本执行失败且未成功恢复',
  REQUIRED_STEP_MISSING:'显式配置的后续必要步骤脚本在本轮未找到调用记录（非无数据提前结束场景）',
  MCP_TOOL_NOT_QUERY:'未在业务场景配置的自定义 MCP/工具；仅凭 query、search、fetch 等通用动词不再认定为业务查询',
  MCP_KNOWLEDGE_RETRIEVAL:'文档或知识库检索类 MCP（如 mcp__docs__search），属于知识检索而非机构业务数据查询',
  METADATA_LOOKUP_ONLY:'仅检索数据库表结构或元数据，未查询业务数据',
  ORCHESTRATION_WRAPPER_ONLY:'子 Agent / 编排工具本身不计入证据，需核验其归属子会话内的实际查询工具',
  TOOL_NAME_UNKNOWN:'工具名称缺失或格式异常，无法识别',
  CHILD_SESSION_DIRECTORY_MISMATCH:'子会话不属于当前实际场景目录（含跨公管/机构场景目录、目录缺失或超出下级目录边界），已拒绝采纳',
  CHILD_SESSION_OWNER_MISMATCH:'子会话归属元数据或 parentID 父子链与当前任务不一致，已拒绝采纳',
  CHILD_SESSION_ROUND_MISMATCH:'子会话创建时间早于本轮任务投递时间，不属于当前执行轮次，已拒绝采纳',
};
const rejectionReasonLabels:Record<string,string>={
  NONE:'已通过业务查询证据校验',
  QUERY_EVIDENCE_MISSING:'缺少已识别且执行成功的业务查询工具记录',
  REQUIRED_STEP_FAILED:'后续必要步骤执行失败且未恢复，禁止按成功结束任务',
  REQUIRED_STEP_MISSING:'显式配置的必要步骤未执行，结论待核验（仅明确无匹配数据时允许提前结束）',
};
const callStatusLabels:Record<string,string>={
  SUCCEEDED:'成功',FAILED:'失败',INCOMPLETE:'未完成',OMITTED:'已省略',
};
const decisionSourceLabels:Record<string,string>={
  NATIVE_EXECUTION:'原生执行判定',
  TOOL_EXECUTION:'工具/脚本执行判定',
  QUERY_EVIDENCE:'查询证据判定',
  REQUIRED_STEP:'必要步骤判定',
  STRUCTURED_STATUS:'结构化排查状态判定',
  FINAL_ANSWER:'最终回答判定',
};
const decisionReasonLabels:Record<string,string>={
  VERIFIED_QUERY_EVIDENCE:'已核验查询证据且排查完成',
  BUSINESS_EXECUTION_COMPLETED:'默认脚本业务执行完成且无未恢复异常',
  TOOL_EXECUTION_FAILED:'工具或业务脚本执行失败且未恢复',
  QUERY_EVIDENCE_MISSING:'缺少有效业务执行或查询证据',
  REQUIRED_STEP_FAILED:'必要后置步骤执行失败且未恢复',
  REQUIRED_STEP_MISSING:'必要后置步骤未执行',
  STAGE_ONLY_REPLY:'仅返回阶段性回复，未形成最终结论',
  PARTIAL_EVIDENCE:'Agent 声明排查未完成或仅部分取证',
  INSUFFICIENT_EVIDENCE:'Agent 声明证据不足',
  EMPTY_ANSWER:'最终结论为空',
  STRUCTURED_STATUS_FAILED:'结构化排查状态返回失败',
  STRUCTURED_STATUS_BLOCKED:'结构化排查状态返回受阻',
  STRUCTURED_STATUS_INSUFFICIENT:'结构化排查状态返回未完成/证据不足',
  NATIVE_EXECUTION_FAILED:'OpenCode 原生执行失败',
  NATIVE_EXECUTION_INTERRUPTED:'OpenCode 原生执行中断',
  PERMISSION_REQUIRED:'需要人工权限授权',
  FORM_REQUIRED:'需要人工填写表单',
  EXECUTION_TIMEOUT:'原生执行等待超时',
};
const recognitionSourceLabels:Record<string,string>={
  CONFIGURED_SCRIPT:'显式配置脚本',
  INFERRED_SCRIPT:'名称推测脚本',
  COMMAND_PREFIX:'命令前缀配置',
  DBHUB_SQL:'DBHub SQL',
  CONFIGURED_MCP:'配置 MCP 工具',
  SCRIPT_EXECUTION:'默认脚本执行',
  NONE:'非查询工具',
};
function describeDecisionSummary(source:string,reason:string,errorCode?:string|null):string{
  const sourceText=decisionSourceLabels[source]??source;
  const reasonText=decisionReasonLabels[reason]??reason;
  const codeText=errorCode?` · 错误码：${errorCode}`:'';
  return `${sourceText}：${reasonText}（${reason}）${codeText}`;
}
function formatDecisionDetail(detail:string):string|null{
  if(!detail.startsWith('{'))return null;
  try{
    const parsed=JSON.parse(detail) as {decisionSource?:unknown;reason?:unknown;errorCode?:unknown};
    if(typeof parsed.decisionSource!=='string')return null;
    const reason=typeof parsed.reason==='string'?parsed.reason:'—';
    const errorCode=typeof parsed.errorCode==='string'?parsed.errorCode:null;
    return describeDecisionSummary(parsed.decisionSource,reason,errorCode);
  }catch{return null;}
}
const queryRecognizedLabels:Record<string,string>={
  YES:'是',NO:'否',UNKNOWN:'未确认',
};
function describeIgnoredReason(reason:string):string{
  if(reason==='QUERY_RECOGNIZED')return '已识别为严格查询证据并采纳';
  if(reason==='BUSINESS_EXECUTION_ACCEPTED')return '默认业务脚本已执行并采纳（不要求固定输出契约）';
  if(reason.startsWith('OMITTED_CALLS:')){
    return `为控制存储长度已省略 ${reason.slice('OMITTED_CALLS:'.length)} 条非关键调用（优先保留关键查询与失败记录）`;
  }
  return ignoredToolReasonLabels[reason]??'其他原因未采纳（请结合工具名称核对执行记录）';
}
/** R18-19：单次调用明细的采纳类型与判定说明，禁止在同一行同时展示“采纳：是”和“不采纳”。 */
function describeCallAdoption(row:ToolCallDiagnostic):string{
  if(row.status==='OMITTED')return '—';
  if(row.verdict==='QUERY_RECOGNIZED')return '严格查询证据';
  if(row.verdict==='BUSINESS_EXECUTION_ACCEPTED')return '默认业务执行';
  if(typeof row.adopted==='boolean')return row.adopted?'已采纳':'未采纳';
  return '未采纳';
}
function describeCallVerdict(row:ToolCallDiagnostic):string{
  if(row.status==='OMITTED')return describeIgnoredReason(row.verdict);
  if(row.adopted===true&&row.verdict!=='QUERY_RECOGNIZED'){
    return '默认业务脚本已执行并采纳（未要求严格查询字段契约）';
  }
  return describeIgnoredReason(row.verdict);
}
function ToolNameTags({names,emptyText}:{names:string[];emptyText:string}){
  if(!names.length)return <span className="institution-evidence-empty">{emptyText}</span>;
  return <span className="institution-evidence-tags">{names.map(name=><code key={name}>{name}</code>)}</span>;
}
/**
 * 查询证据与业务执行诊断面板（R18-19）：
 * 明确区分「业务执行已确认」与「严格查询证据已识别」，
 * 对已正常成功的任务展示实际成功依据，绝不把严格证据为 0 展示成任务失败原因。
 */
function QueryEvidencePanel({evidence,compact=false,taskStatus,decisionSummary}:{
  evidence:QueryEvidenceDiagnostics;compact?:boolean;
  taskStatus?:InstitutionTaskStatus;decisionSummary?:InstitutionDecisionSummary|null;
}){
  const hasAcceptedDefaultExec=Boolean(evidence.callRecords?.some(
    row=>row.verdict==='BUSINESS_EXECUTION_ACCEPTED'||(row.adopted===true&&row.verdict!=='QUERY_RECOGNIZED')));
  const succeededTask=taskStatus==='SUCCEEDED'||
    decisionSummary?.reason==='VERIFIED_QUERY_EVIDENCE'||
    decisionSummary?.reason==='BUSINESS_EXECUTION_COMPLETED';
  const confirmedByDefaultExec=(succeededTask||evidence.rejectionReason==='NONE')&&
    evidence.evidenceCount===0&&(hasAcceptedDefaultExec||succeededTask);
  const verdictText=evidence.evidenceCount>0&&evidence.rejectionReason==='NONE'
    ?'严格查询证据已识别，业务查询核验通过'
    :confirmedByDefaultExec
      ?'业务执行已确认（默认零配置业务脚本已正常完成，严格查询证据允许为 0）'
      :(rejectionReasonLabels[evidence.rejectionReason]??evidence.rejectionReason);
  const showRejectionCode=!confirmedByDefaultExec&&evidence.rejectionReason!=='NONE';
  const body=<dl className="institution-evidence-fields">
    <dt>实际观测到的工具</dt>
    <dd><ToolNameTags names={evidence.observedTools} emptyText="未观测到任何工具调用"/></dd>
    <dt>成功执行的工具</dt>
    <dd><ToolNameTags names={evidence.successfulTools} emptyText="无成功执行的工具"/></dd>
    <dt>严格识别的查询工具</dt>
    <dd><ToolNameTags names={evidence.recognizedQueryTools}
      emptyText={confirmedByDefaultExec?'未配置/未命中严格查询契约（已由默认业务脚本执行确认）':'未识别出严格业务查询工具'}/></dd>
    <dt>{confirmedByDefaultExec?'未计入严格查询证据的说明':'未采纳的工具及原因'}</dt>
    <dd>{evidence.ignoredTools.length
      ?<ul className="institution-evidence-ignored">{evidence.ignoredTools.map((item,index)=>
          <li key={`${item.name}:${item.reason}:${index}`}><code>{item.name}</code><span>{describeIgnoredReason(item.reason)}</span><small>{item.reason}</small></li>)}
        </ul>
      :<span className="institution-evidence-empty">无被忽略的工具</span>}</dd>
    <dt>严格查询证据来源</dt>
    <dd>{evidence.evidenceSource.length
      ?evidence.evidenceSource.map(src=>evidenceSourceLabels[src]??src).join('、')
      :(confirmedByDefaultExec?'默认业务脚本执行（无需严格查询契约来源）':'无严格查询证据来源')}</dd>
    <dt>严格查询证据数量</dt>
    <dd><strong>{evidence.evidenceCount}</strong> 条{confirmedByDefaultExec
      ?'（本次任务已通过默认业务脚本执行完成，严格查询证据允许为 0）'
      :'（按工具调用 ID 去重，事件与快照同源只计一次）'}</dd>
    <dt>执行与证据核验结论</dt>
    <dd>{verdictText}
      {showRejectionCode&&<code className="institution-evidence-code">{evidence.rejectionReason}</code>}</dd>
    {evidence.callRecords&&evidence.callRecords.length>0&&<>
      <dt>按调用诊断明细</dt>
      <dd><table className="institution-evidence-calls">
        <thead><tr><th>调用</th><th>工具</th><th>执行状态</th><th>识别来源</th><th>采纳结论</th><th>判定说明</th></tr></thead>
        <tbody>{evidence.callRecords.map(row=><tr key={`${row.seq}:${row.tool}:${row.verdict}`}>
          <td>{row.seq>0?row.seq:'—'}</td>
          <td>{row.status==='OMITTED'?'—':<code>{row.tool}</code>}</td>
          <td>{callStatusLabels[row.status]??row.status}</td>
          <td>{row.status==='OMITTED'?'—':(row.recognitionSource
            ?(recognitionSourceLabels[row.recognitionSource]??row.recognitionSource)
            :(queryRecognizedLabels[row.queryRecognized]??row.queryRecognized))}</td>
          <td>{describeCallAdoption(row)}</td>
          <td>{describeCallVerdict(row)}</td>
        </tr>)}</tbody>
      </table></dd>
    </>}
  </dl>;
  if(compact){
    return <section className="institution-evidence-card" aria-label="最新查询证据诊断">
      <h3>业务执行与查询证据识别结果</h3>
      {body}
      <p className="institution-evidence-hint">提示：默认启动方式即可开箱兼容既有 Python 业务查询脚本，不限制 JSON 字段名、字段值或文本格式，也无需配置额外环境变量；仅加载 Skill、读取文件、查看目录、版本/环境检查或存在未恢复脚本失败时仍会拦截。如需对特定脚本开启严格白名单或显式空结果契约，可选配 HARNESS_INSTITUTION_QUERY_SCRIPTS；必要后置步骤可选配 HARNESS_INSTITUTION_REQUIRED_SCRIPTS，自定义 MCP 查询工具可选配 HARNESS_INSTITUTION_QUERY_MCP_TOOLS。</p>
    </section>;
  }
  return <details className="institution-evidence-detail" open>
    <summary>查看执行与查询证据明细（共 {evidence.observedTools.length} 种工具，严格查询证据 {evidence.evidenceCount} 条{confirmedByDefaultExec?'，业务执行已确认':''}）</summary>
    {body}
  </details>;
}

const pageView=new URLSearchParams(window.location.search).get('view');
const accessView=pageView==='access';
const usersView=pageView==='users';

/**
 * 「接口接入情况」只展示过去 7 天的调用记录，并不管理平台授权。
 * 这里的 clientId 是 C 服务配置标签，不证明请求者真实来自哪个平台。
 */
function AccessOverviewView({refresh,onForbidden}:{refresh:number;onForbidden:()=>void}){
  const [overview,setOverview]=useState<InstitutionAccessOverview|null>(null);
  const [error,setError]=useState('');
  // React effect 在 refresh 变化时重新发起 GET。通过 live 避免卸载后更新 UI。
  useEffect(()=>{
    let live=true;
    api.institutionAccessOverview().then(data=>{if(live){setOverview(data);setError('');}})
      .catch(e=>{
        if(!live)return;
        if(e instanceof ApiError&&(e.status===403||e.status===401)){
          setOverview(null);onForbidden();return;
        }
        setError(errorText(e));
      });
    return()=>{live=false;};
  },[refresh,onForbidden]);
  return <section className="institution-access-section" aria-label="机构接口接入情况">
    <div className="institution-access-warning">
      <strong>当前接口：无应用层鉴权 · 无 IP 白名单</strong>
      <p>尚未向任何平台分配可验证的调用凭证。所有网络上能够连接 C 服务的客户端均可请求机构排查接口。下表是接口调用时提供的用户标识记录，<b>不是已授权平台或人员名单</b>。</p>
      <p>来源平台“{overview?.currentPlatformLabel??'platform-b'}”来自 C 的配置标签，不代表服务端已确认请求确实来自平台 B。</p>
    </div>
    {error&&<p className="institution-tasks-error" role="alert">{error}</p>}
    <div className="institution-access-summary">
      <div><span>访问控制模式</span><strong>开放直连（不鉴权）</strong></div>
      <div><span>平台身份验证</span><strong>未启用</strong></div>
      <div><span>平台访问白名单</span><strong>未配置</strong></div>
      <div><span>已观察到的业务用户</span><strong>{overview?.users.length??'—'}</strong></div>
    </div>
    <section className="institution-tasks-list institution-access-table" aria-label="已观察到的接口调用用户">
      <h2>调用记录中的业务用户</h2>
      <p>从最近 7 天已保存的任务中统计，最多显示 100 个不同用户。只记录客户端主动声明的信息；不等于认证结果。</p>
      <div className="institution-tasks-table-wrap"><table>
        <thead><tr><th>来源标签</th><th>X-Workbench-User-Id</th><th>任务数量</th><th>成功数量</th><th>最近提交时间</th></tr></thead>
        <tbody>{overview?.users.map(row=><tr key={row.clientId+':'+row.userHash}>
          <td>{row.clientId}</td>
          <td><strong>{row.externalUserId??'历史记录未保存原值'}</strong>
            {!row.externalUserId&&<small>摘要 {row.userHash}…，不可逆向恢复</small>}
          </td>
          <td>{row.taskCount}</td><td>{row.successCount}</td><td>{formatTime(row.lastSeen)}</td>
        </tr>)}</tbody>
      </table></div>
      {overview?.users.length===0&&<p className="institution-tasks-empty">最近 7 天暂无 API 任务调用记录。</p>}
      {!overview&&!error&&<p className="institution-tasks-empty">正在加载接口接入情况…</p>}
    </section>
  </section>;
}

/**
 * 主页面：根据登录/访问权限渲染不同状态。
 *
 * mode 是一个联合类型（loading | profile | pair | ready | denied | error），
 * 可以类比 Java 中的页面状态枚举；但在 TS 中无需定义单独的 enum 类。
 */
export function InstitutionTaskManagementPage(){
  const [mode,setMode]=useState<'loading'|'profile'|'pair'|'ready'|'denied'|'error'>('loading');
  // 登录态/管理员权限只决定前端如何展示；后端每个接口仍重新校验权限。
  const [error,setError]=useState('');
  const [pairCode,setPairCode]=useState('');
  const [pairBusy,setPairBusy]=useState(false);

  // 任务列表：筛选条件、分页、当前结果。
  const [filter,setFilter]=useState<InstitutionTaskStatus|'ALL'>('ALL');
  const [query,setQuery]=useState('');
  const [appliedQuery,setAppliedQuery]=useState('');
  const [offset,setOffset]=useState(0);
  const [pageSize,setPageSize]=useState<20|50|100>(20);
  const [jump,setJump]=useState('1');
  const [page,setPage]=useState<InstitutionTaskPage|null>(null);
  const [listError,setListError]=useState('');
  const [loading,setLoading]=useState(false);

  // 单个任务详情，与任务列表分开请求，避免把敏感的完整结论发到列表接口。
  const [selectedId,setSelectedId]=useState('');
  const [detail,setDetail]=useState<InstitutionAdminTaskDetail|null>(null);
  const [detailError,setDetailError]=useState('');
  const [logOffset,setLogOffset]=useState(0);
  const [logLimit,setLogLimit]=useState<20|50|100>(20);
  const [logPage,setLogPage]=useState<InstitutionTaskLogPage|null>(null);
  const [logError,setLogError]=useState('');

  // 自动刷新驱动列表与运行中的任务详情；首次打开或手动刷新必刷，终态切换不额外请求。
  const [autoRefresh,setAutoRefresh]=useState(0);
  const [manualRefresh,setManualRefresh]=useState(0);
  const detailControl=useRef(createDetailRefreshControl()).current;
  const [detailRefresh,setDetailRefresh]=useState(0);
  const refresh=()=>{setManualRefresh(n=>n+1);setDetailRefresh(detailControl.manual());};
  const selectTask=(id:string)=>{
    setSelectedId(id);setDetail(null);setDetailError('');
    setLogOffset(0);setLogPage(null);setLogError('');
    setDetailRefresh(detailControl.select());
  };
  const handleAccessError=(e:unknown)=>{
    if(e instanceof ApiError&&(e.status===401||e.status===403)){
      setMode(e.status===403?'denied':'profile');return true;
    }
    return false;
  };

  // 1. 页面首次加载：复用工作台已有的登录会话，获取 CSRF Token。
  // 注意：bootstrap 成功只代表有登录态，不代表天然有管理员权限。
  useEffect(()=>{
    let live=true;
    api.bootstrap().then(boot=>{
      if(!live)return;
      api.setCsrf(boot.csrfToken);
      setMode('ready');
    }).catch(e=>{
      if(!live)return;
      if(e instanceof ApiError&&e.status===401)
        setMode(e.code==='PROFILE_LOGIN_REQUIRED'?'profile':'pair');
      else{setError(errorText(e));setMode('error');}
    });
    return()=>{live=false;};
  },[]);

  // 自动刷新：每 5 秒变化一次计数；标签页隐藏时不刷新，不触发 Prompt 重投。
  useEffect(()=>{
    if(mode!=='ready')return;
    const timer=window.setInterval(()=>{
      if(document.hidden)return;
      setAutoRefresh(n=>n+1);
      setDetailRefresh(detailControl.autoTick());
    },5000);
    return()=>window.clearInterval(timer);
  },[mode,detailControl]);

  // 任务列表：仅默认视图请求；切换筛选/分页或刷新时重查。
  useEffect(()=>{
    if(mode!=='ready'||accessView||usersView)return;
    let live=true;
    setLoading(true);
    api.institutionTasks(filter,appliedQuery,offset,undefined,pageSize).then(data=>{
      if(live){
        if(offset>0&&offset>=data.total){setOffset(Math.max(0,Math.ceil(data.total/pageSize)-1)*pageSize);return;}
        setPage(data);setListError('');setJump(String(Math.floor(offset/pageSize)+1));
      }
    }).catch(e=>{
      if(!live||handleAccessError(e))return;
      setListError(errorText(e));
    }).finally(()=>{if(live)setLoading(false);});
    return()=>{live=false;};
  },[mode,filter,appliedQuery,offset,pageSize,autoRefresh,manualRefresh]);

  // 任务详情与诊断日志：由独立刷新计数驱动，终态返回不再触发额外请求。
  useEffect(()=>{
    if(mode!=='ready'||accessView||usersView||!selectedId)return;
    let live=true;
    api.institutionTask(selectedId).then(data=>{
      if(live){detailControl.observe(data.status);setDetail(data);setDetailError('');}
    }).catch(e=>{
      if(!live||handleAccessError(e))return;
      setDetailError(errorText(e));
    });
    return()=>{live=false;};
  },[mode,selectedId,detailRefresh,detailControl]);

  useEffect(()=>{
    if(mode!=='ready'||accessView||usersView||!selectedId)return;
    let live=true;
    api.institutionTaskLogs(selectedId,logOffset,logLimit).then(data=>{
      if(live){
        if(logOffset>0&&logOffset>=data.total){
          setLogOffset(Math.max(0,Math.ceil(data.total/logLimit)-1)*logLimit);return;
        }
        setLogPage(data);setLogError('');
      }
    }).catch(e=>{
      if(!live||handleAccessError(e))return;
      setLogError(errorText(e));
    });
    return()=>{live=false;};
  },[mode,selectedId,logOffset,logLimit,detailRefresh,detailControl]);
  const logPages=Math.max(1,Math.ceil((logPage?.total??0)/logLimit));
  const totalPages=Math.max(1,Math.ceil((page?.total??0)/pageSize));
  function moveTo(index:number){
    if(!Number.isSafeInteger(index)||index<0||index>=totalPages||index*pageSize>1000000)return;
    setOffset(index*pageSize);setJump(String(index+1));
    selectTask('');
  }
  // 以下 JSX 是按 mode 分支返回的视图，类似 Java Controller 选择不同页面模板。
  if(mode==='profile')return <ProfileLogin onLogin={async(name)=>{
    await api.login(name);setMode('ready');
  }}/>;
  if(mode==='pair')return <main className="pair-page"><form className="pair-card" onSubmit={e=>{
    e.preventDefault();if(pairBusy)return;setPairBusy(true);setError('');
    void api.pair(pairCode).then(()=>setMode('ready')).catch(e=>setError(errorText(e))).finally(()=>setPairBusy(false));
  }}><h1>接口任务管理</h1><label>本机配对码
    <input type="password" required value={pairCode} onChange={e=>setPairCode(e.target.value)} autoComplete="off"/>
  </label>{error&&<p role="alert">{error}</p>}
  <button type="submit" disabled={pairBusy||!pairCode.trim()}>连接工作台</button></form></main>;
  if(mode==='denied')return <main className="institution-tasks-page">
    <header className="institution-tasks-header"><div><small>ACCESS RESTRICTED</small><h1>无任务管理权限</h1>
      <p>此页面仅限 C 服务器本机，并要求当前登录用户名属于配置管理文件的 editors 名单。</p>
    </div><a href="/">返回工作台</a></header>
    <p role="alert">请由管理员检查启动目录下的 .workbench/config-access.json；任务数据未开放给当前用户。</p>
  </main>;
  if(mode!=='ready')return <main className="institution-tasks-page"><p role={error?'alert':'status'}>{error||'正在验证本机管理权限…'}</p></main>;

  // 通过 ?view=users 显示用户聚合；?view=access 显示接入记录；默认显示列表。
  return <main className="institution-tasks-page">
    <header className="institution-tasks-header">
      <div><small>SYSTEM ADMINISTRATION</small><h1>{accessView?'接口接入情况':'接口任务管理'}</h1>
        <p>{accessView?'查看机构 API 的开放策略与实际提交的业务用户标识（非授权名单）。':
          usersView?'按照业务用户标识聚合查看排查任务、各执行状态与最终结果。':
          '集中查看接口创建的排查任务、执行状态和最终返回结论。仅本机配置管理员可查看。'}</p></div>
      <nav aria-label="管理页面导航"><a href="/config">场景配置</a><a href="/analytics">访问统计</a><a href="/analytics?view=users">用户访问记录</a><a href="/">返回工作台</a></nav>
    </header>
    <div className="institution-tasks-tabs" role="navigation" aria-label="接口管理导航">
      <a href="/institution-tasks" aria-current={!accessView&&!usersView?'page':undefined}
        className={!accessView&&!usersView?'selected':''}>任务记录</a>
      <a href="/institution-tasks?view=users" aria-current={usersView?'page':undefined}
        className={usersView?'selected':''}>按业务用户聚合</a>
      <a href="/institution-tasks?view=access" aria-current={accessView?'page':undefined}
        className={accessView?'selected':''}>接口接入情况</a>
      <button type="button" onClick={refresh}>刷新</button>
    </div>
    {accessView?<AccessOverviewView refresh={autoRefresh+manualRefresh} onForbidden={()=>setMode('denied')}/>:<>
      <InstitutionConcurrencyControl refresh={autoRefresh+manualRefresh} onForbidden={()=>setMode('denied')}/>
      {usersView?<InstitutionUserGroupsView refresh={autoRefresh+manualRefresh} onForbidden={()=>setMode('denied')}/>:<>
    <div className="institution-tasks-toolbar">
      <form onSubmit={e=>{e.preventDefault();setAppliedQuery(query.trim());setOffset(0);}}>
        <label htmlFor="institution-task-search">任务 ID / 请求号 / 业务用户标识</label>
        <input id="institution-task-search" type="search" value={query} onChange={e=>setQuery(e.target.value)}
          maxLength={128} placeholder="任务 ID、requestId 或 customer-001"/>
        <button type="submit">查询</button>
        {(query||appliedQuery)&&<button type="button" className="institution-tasks-secondary" onClick={()=>{
          setQuery('');setAppliedQuery('');setOffset(0);
        }}>清除</button>}
      </form>
      <label htmlFor="institution-task-status">状态
        <select id="institution-task-status" value={filter} onChange={e=>{
          setFilter(e.target.value as InstitutionTaskStatus|'ALL');setOffset(0);
        }}>{statuses.map(s=><option key={s} value={s}>{s==='ALL'?'全部状态':statusLabels[s]}</option>)}</select>
      </label>
      <button type="button" className="institution-tasks-secondary" onClick={refresh}>刷新</button>
    </div>
    <div className="institution-tasks-meta">
      <span>当前结果：{page?.total??'—'} 条</span>
      <span>{loading?'刷新中…':'每 5 秒自动刷新'} · 数据保留 7 天 · 北京时间</span>
    </div>
    {listError&&<p className="institution-tasks-error" role="alert">{listError}</p>}
    <div className="institution-tasks-layout">
      <section className="institution-tasks-list" aria-label="接口任务列表">
        <div className="institution-tasks-table-wrap">
          <table><thead><tr><th>任务 / 请求号</th><th>业务用户</th><th>排查日期</th><th>执行状态</th><th>创建时间</th><th>操作</th></tr></thead>
            <tbody>{page?.items.map(task=><tr key={task.taskId} className={selectedId===task.taskId?'selected':''}>
              <td><strong title={task.taskId}>{task.taskId.slice(0,8)}…</strong>
                <small title={task.requestId}>{task.requestId}</small></td>
              <td title={task.externalUserId??'旧记录仅保存了摘要'}>{task.externalUserId??'旧记录'}</td>
              <td>{task.day}</td>
              <td><span className={'institution-task-status '+task.status.toLowerCase()}>
                {statusLabels[task.status]}</span>
                {task.errorCode&&<small className="institution-task-reason" title={describeTaskFailure(task.errorCode)}>
                  {task.errorCode}
                </small>}</td>
              <td>{formatTime(task.createdAt)}</td>
              <td><button type="button" className="institution-tasks-open" aria-label={'查看任务 '+task.taskId}
                onClick={()=>selectTask(task.taskId)}>详情</button>
                <button type="button" className="institution-tasks-open" aria-label={'诊断任务 '+task.taskId}
                  onClick={()=>selectTask(task.taskId)}>诊断</button></td>
            </tr>)}</tbody></table>
        </div>
        {!page&&!listError&&<p className="institution-tasks-empty">正在读取任务…</p>}
        {page?.items.length===0&&<p className="institution-tasks-empty">暂无符合条件的接口任务</p>}
        <div className="institution-tasks-pager" aria-label="接口任务分页">
          <label htmlFor="institution-page-size">每页
            <select id="institution-page-size" value={pageSize} onChange={e=>{
              setPageSize(Number(e.target.value) as 20|50|100);setOffset(0);setJump('1');
              selectTask('');
            }}><option value={20}>20 条</option><option value={50}>50 条</option><option value={100}>100 条</option></select>
          </label>
          <button type="button" disabled={offset===0} onClick={()=>moveTo(Math.floor(offset/pageSize)-1)}>上一页</button>
          <span>第 {Math.floor(offset/pageSize)+1} / {totalPages} 页 · 共 {page?.total??0} 条</span>
          <button type="button" disabled={!page||offset+pageSize>=page.total}
            onClick={()=>moveTo(Math.floor(offset/pageSize)+1)}>下一页</button>
          <form onSubmit={e=>{e.preventDefault();moveTo(Number(jump)-1);}}>
            <input type="number" aria-label="跳转页码" min={1} max={totalPages} value={jump}
              onChange={e=>setJump(e.target.value)}/>
            <button type="submit" disabled={!jump||Number(jump)<1||Number(jump)>totalPages}>跳转</button>
          </form>
        </div>
      </section>
      <section className="institution-tasks-detail" aria-label="任务执行详情">
        {!selectedId?<div className="institution-tasks-empty">选择左侧任务，查看执行状态与最终返回结果。</div>:<>
          <header><h2>任务详情</h2><button type="button" className="institution-tasks-secondary"
            onClick={refresh}>更新状态</button></header>
          {detailError&&<p role="alert" className="institution-tasks-error">{detailError}</p>}
          {!detail&&!detailError?<p className="institution-tasks-empty">正在加载任务详情…</p>:detail&&<>
            <div className="institution-tasks-fields">
              <span>状态</span><strong><span className={'institution-task-status '+detail.status.toLowerCase()}>
                {statusLabels[detail.status]}</span></strong>
              <span>任务 ID</span><code>{detail.taskId}</code>
              <span>来源系统</span><span>{detail.clientId}</span>
              <span>请求号</span><span>{detail.requestId}</span>
              <span>业务用户 ID</span><span>{detail.externalUserId??'历史记录仅保存摘要'}</span>
              <span>用户标识摘要</span><span>{detail.userHash}…</span>
              <span>排查日期</span><span>{detail.day}</span>
              <span>网管服务名</span><span>{detail.gatewayServiceName??'历史任务未记录'}</span>
              <span>报文编号</span><span>{detail.msgSn??'已清理（任务结束后不保留）'}</span>
              <span>创建时间</span><span>{formatTime(detail.createdAt)}</span>
              <span>最后更新</span><span>{formatTime(detail.updatedAt)}</span>
              {detail.decisionSummary&&<>
                <span>最终判定原因</span>
                <span>{describeDecisionSummary(detail.decisionSummary.decisionSource,
                  detail.decisionSummary.reason,detail.decisionSummary.errorCode)}</span>
              </>}
              {detail.buildInfo&&<>
                <span>工作台版本</span>
                <code>{detail.buildInfo.commit
                  ?`${detail.buildInfo.version} (${detail.buildInfo.commit.slice(0,8)})`
                  :detail.buildInfo.version}</code>
              </>}
            </div>
            {detail.errorCode&&<p className="institution-tasks-error" role="alert">
              异常代码：{detail.errorCode}。{describeTaskFailure(detail.errorCode)}
            </p>}
            {detail.queryEvidence&&<QueryEvidencePanel evidence={detail.queryEvidence} compact
              taskStatus={detail.status} decisionSummary={detail.decisionSummary??null}/>}
            <div className="institution-tasks-answer"><h3>最终返回结果</h3>
              {detail.result?.summary?<div className="institution-tasks-markdown"><Markdown>{detail.result.summary}</Markdown></div>:
                <p className="institution-tasks-empty">{active(detail.status)?'任务尚未完成，完成后会自动显示最终结论。':
                  detail.status==='UNKNOWN'?'执行状态无法确认，需人工核验；不会自动重跑。':
                  detail.status==='FAILED'?'任务执行失败，未保存最终结论，请查看下方「任务执行诊断」与「业务查询证据识别结果」定位具体判定来源与原因。':'暂无最终返回结果。'}</p>}
            </div>
            <section className="institution-task-logs" aria-label="任务执行诊断日志">
              <header><h3>任务执行诊断</h3><small>最新在前 · 仅本机管理员可查看 · 失败事件保留原始错误信息</small></header>
              {logError&&<p role="alert" className="institution-tasks-error">{logError}</p>}
              <ol className="institution-task-event-list">
                {logPage?.items.map(item=><li key={item.seq} className={'institution-task-event '+item.level.toLowerCase()}>
                  <time dateTime={item.at}>{formatTime(item.at)}</time>
                  <strong>{diagnosticLabels[item.eventType]??item.eventType}</strong>
                  {item.eventType==='QUERY_EVIDENCE_DIAGNOSTIC'&&item.queryEvidence
                    ?<QueryEvidencePanel evidence={item.queryEvidence}
                      taskStatus={detail.status} decisionSummary={detail.decisionSummary??null}/>
                    :item.detail&&<code>{formatDecisionDetail(item.detail)??item.detail}</code>}
                  {item.failure&&<details className="institution-task-failure-detail">
                    <summary>查看失败原因与排查建议</summary>
                    <dl>
                      <dt>故障类别</dt><dd>{failureCategories[item.failure.category]??'原因未识别'}</dd>
                      <dt>错误说明</dt><dd>{item.failure.reason}</dd>
                      <dt>技术错误码</dt><dd><code>{item.failure.errorCode??'原生未提供'}</code></dd>
                      <dt>原生错误类型</dt><dd><code>{item.failure.nativeType??'原生未提供'}</code></dd>
                      <dt>工具调用 ID</dt><dd><code>{item.failure.toolCallId??'原生未提供'}</code></dd>
                      <dt>信息来源</dt><dd>{failureOrigin[item.failure.origin]??'未知'}</dd>
                      <dt>建议检查</dt><dd>{item.failure.suggestion}</dd>
                    </dl>
                    <h4>原始失败信息（未脱敏）</h4>
                    {item.failure.rawError
                      ?<pre className="institution-task-raw-error">{item.failure.rawError}</pre>
                      :<p className="institution-task-failure-notice">OpenCode 未提供原始错误对象，需查看原生会话或 MCP 日志。</p>}
                    {item.failure.rawTruncated&&
                      <p className="institution-task-failure-notice">原始错误超出 128K 字符存储上限，仅展示前 128K 字符。</p>}
                    <p className="institution-task-failure-notice">
                      原始错误可能包含 SQL、访问令牌或业务数据，仅本机管理员可见，请勿公开转发。
                      单次工具失败不一定代表整个任务执行失败。
                    </p>
                  </details>}
                </li>)}
              </ol>
              {logPage?.items.length===0&&<p className="institution-tasks-empty">暂无执行日志。旧任务不会补录未曾采集的事件。</p>}
              <div className="institution-tasks-pager" aria-label="诊断日志分页">
                <label>每页 <select aria-label="日志每页条数" value={logLimit} onChange={e=>{
                  setLogLimit(Number(e.target.value) as 20|50|100);setLogOffset(0);setLogPage(null);
                }}><option value={20}>20 条</option><option value={50}>50 条</option><option value={100}>100 条</option></select></label>
                <button type="button" disabled={logOffset===0} onClick={()=>setLogOffset(Math.max(0,logOffset-logLimit))}>上一页</button>
                <span>第 {Math.floor(logOffset/logLimit)+1} / {logPages} 页 · 共 {logPage?.total??0} 条</span>
                <button type="button" disabled={!logPage||logOffset+logLimit>=logPage.total}
                  onClick={()=>setLogOffset(logOffset+logLimit)}>下一页</button>
              </div>
            </section>
          </>}
        </>}
      </section>
    </div>
    </>}
    </>}
  </main>;
}
