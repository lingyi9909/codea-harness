/**
 * 机构任务 SQLite 仓储
 *
 * 职责：保存幂等请求、任务状态、并发档位、原生 Session 回收关联与用户聚合。
 * Java 研发阅读提示：
 * - 本类相当于 Repository/DAO，上层 InstitutionIntegration 是 Service，HTTP 路由是 Controller。
 * - DatabaseSync.prepare().get()/all()/run() 类似 JDBC PreparedStatement；同步执行，SQL 完成才继续下一条 JS。
 * - 阅读顺序：建表与迁移 -> 租约 -> 幂等创建 -> 状态机 take/finish -> 分批清理 -> 统计。
 *
 * 关键约束：
 * - GET/管理查询一律只读，绝不触发全局 DELETE，避免高频查询进入写路径与锁冲突。
 * - 为 created_at 建索引，物理清理改为启动及定时分批执行，命中时间索引。
 * - 过期幂等键仅在创建时按 (client_id,user_hash,request_id) 做单行、带 created_at < cutoff 的删除。
 * - 独立持久化待回收 Session 关联，且禁止随任务级联删除，保证过期任务物理清理后仍可对账。
 */
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,chmodSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,relative,sep} from 'node:path';
import {AuthProblem} from './auth.ts';
import {decodeSafeFailure} from './institution-failure-diagnostics.ts';
import {redactDiagnosticText} from './institution/diagnostic-redaction.ts';
import {parseQueryEvidenceDiagnostics} from './institution/query-evidence.ts';
import {
  DIAGNOSTIC_EVENT,
  INSTITUTION_ERROR_CODE,
  INSTITUTION_LIMITS,
  institutionDigest,
  parseDecisionSummary,
  workbenchBuildInfo,
  type DecisionSummary,
} from './institution/constants.ts';

const RETENTION_MS = INSTITUTION_LIMITS.RETENTION_MS;
const CLEANUP_BATCH_SIZE = INSTITUTION_LIMITS.CLEANUP_BATCH_SIZE;
const CLEANUP_INTERVAL_MS = INSTITUTION_LIMITS.CLEANUP_INTERVAL_MS;
const DIGEST = institutionDigest;
const payloadHashFor = (day: string, msgSn: string, gatewayServiceName: string): string =>
  DIGEST(JSON.stringify([day, msgSn, gatewayServiceName]));

/** 对外任务状态：沿用 V1 五种状态，禁止在本批扩张对外枚举。 */
export type TaskStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

/** 数据库实体：snake_case 字段与 institution_api_tasks 的列名一一对应。 */
export type TaskRow = {
  id: string;
  client_id: string;
  user_hash: string;
  request_id: string;
  payload_hash: string;
  day: string;
  msg_sn: string;
  gateway_service_name: string | null;
  status: TaskStatus;
  session_id: string | null;
  result_text: string | null;
  error_code: string | null;
  external_user_id: string | null;
  delivery_stage: TaskDeliveryStage;
  fingerprint: string | null;
  prompt_sent_at: number | null;
  created_at: number;
  updated_at: number;
};

/** 持久化阶段：用于 API06 分阶段恢复，区分“未投递”与“可能已投递”。 */
export const TASK_DELIVERY_STAGE = {
  CLAIMED: 'CLAIMED',
  DISPATCHED: 'DISPATCHED',
  FINALIZED: 'FINALIZED',
} as const;
export type TaskDeliveryStage = (typeof TASK_DELIVERY_STAGE)[keyof typeof TASK_DELIVERY_STAGE];

/** as const 保留精确数值，InstitutionConcurrency 就变成 3|5|10|15。 */
export const INSTITUTION_CONCURRENCY_OPTIONS = [3, 5, 10, 15] as const;
export type InstitutionConcurrency = (typeof INSTITUTION_CONCURRENCY_OPTIONS)[number];

/** 类型守卫：既做运行时校验，也告诉 TS 编译器 n 是允许的档位。 */
export const validConcurrency = (n: unknown): n is InstitutionConcurrency =>
  typeof n === 'number' && INSTITUTION_CONCURRENCY_OPTIONS.includes(n as InstitutionConcurrency);

/** 待回收 Session 关联的持久化状态；API04 第二批据此执行实际远端回收。 */
export const CLEANUP_STATE = {
  PENDING: 'PENDING',
  CLEANED: 'CLEANED',
  UNRESOLVED: 'UNRESOLVED',
} as const;

export type InstitutionTaskStoreOptions = {
  /** 服务归属标识，写入待回收记录；默认由工作目录指纹生成。 */
  serviceIdentity?: string;
  /** 是否启动定时分批清理；单元测试可关闭以精确控制清理时机。 */
  scheduleCleanup?: boolean;
  /**
   * 是否由仓储构造函数直接将 QUEUED/RUNNING 改为 UNKNOWN。
   * 默认 true 保持旧版直接调用方兼容；服务启动恢复显式传 false，
   * 由 InstitutionIntegration 按投递阶段执行分阶段对账，避免误判或重复投递。
   */
  autoReconcile?: boolean;
};

/**
 * SQLite 任务仓储（类比 Java 的 Repository/DAO）。
 * 只处理数据持久化、幂等、状态迁移与统计，不负责调用 OpenCode。
 */
export class InstitutionTaskStore {
  private readonly db: DatabaseSync;
  private readonly lease = JSON.stringify({pid: process.pid, token: randomUUID()});
  private readonly serviceIdentity: string;
  private readonly cleanupTimer?: NodeJS.Timeout;
  private closed = false;

  /**
   * 首次打开时自动建表/兼容旧库；已有 RUNNING/QUEUED 统一标记 UNKNOWN。
   * 类比 Java 应用启动时执行数据库迁移，绝不自动重试可能已触发的业务动作。
   *
   * @param path SQLite 文件路径，必须位于项目工作目录之外
   * @param workspace OpenCode 工作目录，用于校验数据文件不落入代码仓库
   * @param options 服务归属与定时清理开关
   */
  constructor(path: string, workspace?: string, options: InstitutionTaskStoreOptions = {}) {
    if (!isAbsolute(path) || path.startsWith('\\\\') || path.startsWith('//')) {
      throw new Error('INSTITUTION_API_DB_PATH_INVALID');
    }
    if (workspace) {
      const relativePath = relative(workspace, path);
      if (relativePath === '' || (relativePath !== '..' && !relativePath.startsWith('..' + sep) && !isAbsolute(relativePath))) {
        throw new Error('INSTITUTION_API_DB_MUST_BE_OUTSIDE_WORKSPACE');
      }
    }
    mkdirSync(dirname(path), {recursive: true, mode: 0o700});
    if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) {
      throw new Error('INSTITUTION_API_DB_PATH_INVALID');
    }
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    // WAL 支持读写并行；busy_timeout 允许在 SQLite 文件短暂占用时等待。
    this.db.exec("PRAGMA journal_mode=WAL;PRAGMA busy_timeout=3000;PRAGMA foreign_keys=ON;" +
      "CREATE TABLE IF NOT EXISTS institution_api_tasks (" +
      "id TEXT PRIMARY KEY,client_id TEXT NOT NULL,user_hash TEXT NOT NULL," +
      "request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,day TEXT NOT NULL,msg_sn TEXT NOT NULL," +
      "gateway_service_name TEXT," +
      "status TEXT NOT NULL,session_id TEXT,result_text TEXT,error_code TEXT,external_user_id TEXT," +
      // 投递阶段与配置指纹，用于区分“可证明未投递”与“可能已投递”。
      "delivery_stage TEXT NOT NULL DEFAULT 'CLAIMED',fingerprint TEXT,prompt_sent_at INTEGER," +
      "created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL," +
      "UNIQUE(client_id,user_hash,request_id));" +
      // 以 created_at 为首列的索引，供 7 天有效期过滤与分批物理清理命中。
      "CREATE INDEX IF NOT EXISTS ix_institution_api_tasks_created ON institution_api_tasks(created_at);" +
      "CREATE INDEX IF NOT EXISTS ix_institution_api_task_status ON institution_api_tasks(status,created_at);" +
      "CREATE TABLE IF NOT EXISTS institution_api_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);" +
      "INSERT OR IGNORE INTO institution_api_settings(key,value) VALUES ('max_concurrency','3');" +
      "CREATE TABLE IF NOT EXISTS institution_api_task_events (" +
      "seq INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL REFERENCES institution_api_tasks(id) ON DELETE CASCADE," +
      "at INTEGER NOT NULL,level TEXT NOT NULL,event_type TEXT NOT NULL,detail TEXT,native_event_id TEXT);" +
      "CREATE INDEX IF NOT EXISTS ix_institution_task_events_task_seq ON institution_api_task_events(task_id,seq DESC);" +
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_institution_task_native_event ON institution_api_task_events(task_id,native_event_id);" +
      // 独立、持久的待回收记录：故意不设外键，禁止随任务级联删除。
      "CREATE TABLE IF NOT EXISTS institution_api_session_cleanup (" +
      "task_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,owner_instance TEXT NOT NULL," +
      "status TEXT NOT NULL,created_at INTEGER NOT NULL,due_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS ix_institution_session_cleanup_status ON institution_api_session_cleanup(status,due_at);");

    const normalizedWorkspace = workspace ? realpathSync.native(workspace) : undefined;
    const workspaceFingerprint = normalizedWorkspace
      ? DIGEST(process.platform === 'win32' ? normalizedWorkspace.toLowerCase() : normalizedWorkspace)
      : undefined;
    this.serviceIdentity = options.serviceIdentity ??
      (workspaceFingerprint ? 'single:' + workspaceFingerprint : 'institution-api');

    try {
      this.claimExclusive(workspace);
    } catch (error) {
      this.db.close();
      throw error;
    }
    // 保留所有历史任务。其哈希用户 ID 不可逆。
    const columns = this.db.prepare("PRAGMA table_info(institution_api_tasks)").all() as Array<{name: string}>;
    if (!columns.some(column => column.name === 'external_user_id')) {
      this.db.exec("ALTER TABLE institution_api_tasks ADD COLUMN external_user_id TEXT");
    }
    // 历史任务没有网管服务名，保留 NULL；不能猜测或重写已有请求摘要和排查结果。
    if (!columns.some(column => column.name === 'gateway_service_name')) {
      this.db.exec("ALTER TABLE institution_api_tasks ADD COLUMN gateway_service_name TEXT");
    }
    // 增量迁移投递阶段与指纹字段：旧库历史任务的指纹保留 NULL，无法证明投递阶段时不重放。
    if (!columns.some(column => column.name === 'delivery_stage')) {
      this.db.exec("ALTER TABLE institution_api_tasks ADD COLUMN delivery_stage TEXT NOT NULL DEFAULT 'CLAIMED'");
    }
    if (!columns.some(column => column.name === 'fingerprint')) {
      this.db.exec('ALTER TABLE institution_api_tasks ADD COLUMN fingerprint TEXT');
    }
    if (!columns.some(column => column.name === 'prompt_sent_at')) {
      this.db.exec('ALTER TABLE institution_api_tasks ADD COLUMN prompt_sent_at INTEGER');
    }
    this.db.prepare("UPDATE institution_api_tasks SET delivery_stage='DISPATCHED' " +
      "WHERE session_id IS NOT NULL AND delivery_stage='CLAIMED'").run();
    // 存量有 Session 的任务回填待回收记录；只有回填完成后才允许按 7 天有效期物理清理。
    this.backfillSessionCleanup();

    if (options.autoReconcile !== false) {
      // 兼容旧版直接构造仓储的调用方：诊断日志写入失败不能阻断状态迁移。
      try {
        this.db.prepare("INSERT INTO institution_api_task_events(task_id,at,level,event_type,detail) " +
          "SELECT id,?,'WARN','TASK_RESTARTED','PROCESS_RESTARTED' FROM institution_api_tasks " +
          "WHERE status IN ('QUEUED','RUNNING')").run(Date.now());
      } catch {
        // Best effort only.
      }
      // 崩溃或重启不得静默重放模型/工具动作：无法证明投递阶段时统一 UNKNOWN。
      this.db.prepare("UPDATE institution_api_tasks SET status='UNKNOWN',error_code=?,updated_at=?" +
        " WHERE status IN ('QUEUED','RUNNING')").run(INSTITUTION_ERROR_CODE.PROCESS_RESTARTED, Date.now());
    }

    // 启动时执行有界分批清理，其余由定时器分批处理，绝不在 GET 中执行 DELETE。
    this.pruneExpiredBatch(Date.now() - RETENTION_MS, CLEANUP_BATCH_SIZE * 10);
    if (options.scheduleCleanup !== false) {
      this.cleanupTimer = setInterval(() => {
        try {
          this.pruneExpiredBatch(Date.now() - RETENTION_MS);
        } catch {
          // 定时清理失败不得影响业务读写，下一周期重试。
        }
      }, CLEANUP_INTERVAL_MS);
      this.cleanupTimer.unref();
    }
  }

  /** 统一写事务边界：异常一律回滚，避免多层重复 BEGIN/COMMIT/ROLLBACK。 */
  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * 原子占用数据库租约：同一队列绝不允许两个服务进程同时领取。
   * 工作目录指纹防止跨项目误用；已退出进程留下的过期租约可安全回收，
   * 但不代表其未完成的任务已经结束。
   */
  private claimExclusive(workspace?: string): void {
    const normalized = workspace ? realpathSync.native(workspace) : undefined;
    const fingerprint = normalized
      ? DIGEST(process.platform === 'win32' ? normalized.toLowerCase() : normalized)
      : undefined;
    this.transaction(() => {
      const owner = this.db.prepare("SELECT value FROM institution_api_settings WHERE key='workspace_fingerprint'")
        .get() as {value: string} | undefined;
      if (owner && fingerprint && owner.value !== fingerprint) {
        throw new AuthProblem(409, 'INSTITUTION_API_DB_WORKSPACE_CONFLICT');
      }
      const holder = this.db.prepare("SELECT value FROM institution_api_settings WHERE key='active_instance'")
        .get() as {value: string} | undefined;
      if (holder) {
        let alive = true;
        try {
          const info = JSON.parse(holder.value) as {pid: number; token: string};
          if (!Number.isSafeInteger(info.pid) || info.pid <= 0 || typeof info.token !== 'string') {
            throw new Error('INVALID_LEASE');
          }
          try {
            process.kill(info.pid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
              alive = false;
            }
          }
        } catch {
          // 租约元数据损坏时按占用处理，绝不重置仍在运行的任务。
        }
        if (alive) {
          throw new AuthProblem(409, 'INSTITUTION_API_DB_ALREADY_IN_USE');
        }
      }
      if (fingerprint && !owner) {
        this.db.prepare("INSERT INTO institution_api_settings(key,value) VALUES('workspace_fingerprint',?)")
          .run(fingerprint);
      }
      this.db.prepare("INSERT INTO institution_api_settings(key,value) VALUES('active_instance',?) " +
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(this.lease);
    });
  }

  /** 为已存在但未登记的原生 Session 建立待回收关联；与任务物理清理解耦。 */
  private backfillSessionCleanup(): void {
    const now = Date.now();
    this.db.prepare("INSERT OR IGNORE INTO institution_api_session_cleanup " +
      "(task_id,session_id,owner_instance,status,created_at,due_at) " +
      "SELECT id,session_id,?,'PENDING',created_at,? FROM institution_api_tasks " +
      "WHERE session_id IS NOT NULL").run(this.serviceIdentity, now + RETENTION_MS);
  }

  /**
   * 按 7 天有效期分批物理清理过期任务。
   * 使用 created_at 时间索引查找主键，再按主键单行删除；关联诊断事件随外键级联清理，
   * 独立待回收记录不被级联删除。
   *
   * @param cutoff 清理截止时间戳（created_at < cutoff 视为过期）
   * @param maxRows 单次调用的删除上限，避免长事务阻塞主线程
   * @returns 实际删除的任务行数
   */
  pruneExpiredBatch(cutoff = Date.now() - RETENTION_MS, maxRows: number = CLEANUP_BATCH_SIZE): number {
    const ids = this.db.prepare(
      "SELECT id FROM institution_api_tasks WHERE created_at < ? ORDER BY created_at LIMIT ?",
    ).all(cutoff, maxRows) as Array<{id: string}>;
    if (!ids.length) {
      return 0;
    }
    const remove = this.db.prepare('DELETE FROM institution_api_tasks WHERE id=? AND created_at<?');
    return this.transaction(() => {
      let deleted = 0;
      for (const row of ids) {
        deleted += Number(remove.run(row.id, cutoff).changes);
      }
      return deleted;
    });
  }

  /**
   * 查询侧统一七天有效期截止时间戳。
   * 物理清理按 15 分钟分批执行，在行尚未删除的窗口内，所有读路径与 take()
   * 必须使用同一 cutoff 过滤，保证 GET 不可见与 POST 幂等覆盖口径一致。
   */
  private retentionCutoff(): number {
    return Date.now() - RETENTION_MS;
  }

  /** 创建任务（Java 类比：幂等 insertIfAbsent）。 */
  create(
    clientId: string,
    userHash: string,
    requestId: string,
    day: string,
    msgSn: string,
    gatewayServiceName: string,
    externalUserId?: string,
    /** 入队时持久化的当前配置指纹；从未领取即重启时据此安全恢复排队（R4）。 */
    fingerprint?: string | null,
  ): {row: TaskRow; created: boolean} {
    const payloadHash = payloadHashFor(day, msgSn, gatewayServiceName);
    const id = randomUUID();
    const now = Date.now();
    const cutoff = this.retentionCutoff();
    const lookupKey = this.db.prepare(
      'SELECT * FROM institution_api_tasks WHERE client_id=? AND user_hash=? AND request_id=?',
    );
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO institution_api_tasks " +
      "(id,client_id,user_hash,request_id,payload_hash,day,msg_sn,gateway_service_name,external_user_id,status,fingerprint,created_at,updated_at) " +
      "VALUES (?,?,?,?,?,?,?,?,?,'QUEUED',?,?,?)",
    );
    const deleteExpired = this.db.prepare(
      'DELETE FROM institution_api_tasks WHERE id=? AND created_at<?',
    );

    // 在同一写事务内使用统一 cutoff：仅对已过期且回收关联已保全的旧幂等键执行单行删除；
    // 未过期的重复请求继续复用原任务，不同参数仍返回 409。
    const {row: saved, created} = this.transaction(() => {
      let row = lookupKey.get(clientId, userHash, requestId) as TaskRow | undefined;
      if (row && row.created_at < cutoff) {
        deleteExpired.run(row.id, cutoff);
        row = undefined;
      }
      let created = false;
      if (!row) {
        const change = insert.run(id, clientId, userHash, requestId, payloadHash, day, msgSn,
          gatewayServiceName, externalUserId ?? null, fingerprint ?? null, now, now);
        created = Number(change.changes) === 1;
      }
      return {row: lookupKey.get(clientId, userHash, requestId) as TaskRow | undefined, created};
    });
    if (!saved) {
      throw new Error('INSTITUTION_API_TASK_NOT_SAVED');
    }
    if (saved.payload_hash !== payloadHash) {
      throw new AuthProblem(409, 'REQUEST_ID_PAYLOAD_CONFLICT');
    }
    if (created) {
      this.recordDiagnostic(saved.id, DIAGNOSTIC_EVENT.TASK_CREATED);
    }
    return {row: saved, created};
  }

  /**
   * 给 B 平台查询自己的任务，必须同时匹配业务用户哈希（WHERE 条件）。
   * 纯只读 SELECT，不调用 prune()，不会在执行读事务时升级为写锁。
   */
  get(clientId: string, userHash: string, id: string): TaskRow | undefined {
    return this.db.prepare(
      'SELECT * FROM institution_api_tasks WHERE id=? AND client_id=? AND user_hash=? AND created_at>=?',
    ).get(id, clientId, userHash, this.retentionCutoff()) as TaskRow | undefined;
  }

  /** 按任务 ID 读取完整行，供运行期间停止未确认任务的安全复核使用。 */
  byId(id: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM institution_api_tasks WHERE id=? AND created_at>=?')
      .get(id, this.retentionCutoff()) as TaskRow | undefined;
  }

  /** 读取管理员设置的最大并发数。数据库值只允许 3/5/10/15。 */
  concurrency(): InstitutionConcurrency {
    const row = this.db.prepare("SELECT value FROM institution_api_settings WHERE key='max_concurrency'")
      .get() as {value: string} | undefined;
    const value = Number(row?.value ?? '3');
    if (!validConcurrency(value)) {
      throw new Error('INSTITUTION_CONCURRENCY_CONFIG_INVALID');
    }
    return value;
  }

  /** 修改最大并发数（持久化）；不负责中断现有运行任务。 */
  setConcurrency(n: InstitutionConcurrency): InstitutionConcurrency {
    if (!validConcurrency(n)) {
      throw new AuthProblem(400, 'INSTITUTION_CONCURRENCY_INVALID');
    }
    this.db.prepare("UPDATE institution_api_settings SET value=? WHERE key='max_concurrency'").run(String(n));
    return this.concurrency();
  }

  /** 用于后台仪表盘的运行中/排队中数量。 */
  queueCounts(): {running: number; queued: number} {
    const rows = this.db.prepare(
      "SELECT status,COUNT(*) AS n FROM institution_api_tasks WHERE status IN ('QUEUED','RUNNING') " +
      'AND created_at>=? GROUP BY status',
    ).all(this.retentionCutoff()) as Array<{status: string; n: number}>;
    return {
      running: rows.find(row => row.status === 'RUNNING')?.n ?? 0,
      queued: rows.find(row => row.status === 'QUEUED')?.n ?? 0,
    };
  }

  /** 按业务用户聚合（类比 SQL 的 GROUP BY）；只读，不触发清理。 */
  groupsAdmin(query: string | undefined, offset: number, limit = 50) {
    const clauses = ['created_at>=?'];
    const params: Array<string | number> = [this.retentionCutoff()];
    if (query) {
      clauses.push('external_user_id=?');
      params.push(query);
    }
    const where = ' WHERE ' + clauses.join(' AND ');
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM (SELECT 1 FROM institution_api_tasks' + where +
      ' GROUP BY client_id,user_hash)').get(...params) as {n: number};
    const rows = this.db.prepare(
      'SELECT client_id,user_hash,MAX(external_user_id) AS external_user_id,COUNT(*) AS total,' +
      "SUM(CASE WHEN status='QUEUED' THEN 1 ELSE 0 END) AS queued," +
      "SUM(CASE WHEN status='RUNNING' THEN 1 ELSE 0 END) AS running," +
      "SUM(CASE WHEN status='SUCCEEDED' THEN 1 ELSE 0 END) AS succeeded," +
      "SUM(CASE WHEN status='FAILED' THEN 1 ELSE 0 END) AS failed," +
      "SUM(CASE WHEN status='UNKNOWN' THEN 1 ELSE 0 END) AS unknown," +
      'MAX(created_at) AS last_seen FROM institution_api_tasks' + where +
      ' GROUP BY client_id,user_hash ORDER BY last_seen DESC LIMIT ? OFFSET ?',
    ).all(...params, limit, offset) as Array<{
      client_id: string;
      user_hash: string;
      external_user_id: string | null;
      total: number;
      queued: number;
      running: number;
      succeeded: number;
      failed: number;
      unknown: number;
      last_seen: number;
    }>;
    return {
      total: count.n,
      limit,
      offset,
      items: rows.map(row => ({
        clientId: row.client_id,
        userHash: row.user_hash,
        externalUserId: row.external_user_id,
        total: row.total,
        queued: row.queued,
        running: row.running,
        succeeded: row.succeeded,
        failed: row.failed,
        unknown: row.unknown,
        lastSeen: new Date(row.last_seen).toISOString(),
      })),
    };
  }

  /** 管理视图公共字段；userHash 仅展示截断摘要，避免暴露完整哈希。 */
  private adminBase(row: Pick<TaskRow,
    'id' | 'client_id' | 'user_hash' | 'external_user_id' | 'request_id' | 'day' | 'msg_sn' |
    'gateway_service_name' | 'status' | 'error_code' | 'created_at' | 'updated_at'>) {
    return {
      taskId: row.id,
      clientId: row.client_id,
      userHash: row.user_hash.slice(0, 12),
      externalUserId: row.external_user_id,
      requestId: row.request_id,
      day: row.day,
      msgSn: row.msg_sn || null,
      gatewayServiceName: row.gateway_service_name,
      status: row.status,
      errorCode: row.error_code,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  /** 管理后台任务列表：参数采用绑定值，不拼接用户输入到 SQL 语句；只读。 */
  listAdmin(statusFilter: TaskStatus | undefined, query: string | undefined, offset: number, userHash?: string, limit = 50) {
    const clauses: string[] = ['created_at>=?'];
    const params: Array<string | number> = [this.retentionCutoff()];
    if (statusFilter) {
      clauses.push('status=?');
      params.push(statusFilter);
    }
    if (query) {
      clauses.push('(id=? OR request_id=? OR external_user_id=?)');
      params.push(query, query, query);
    }
    if (userHash) {
      clauses.push('user_hash=?');
      params.push(userHash);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM institution_api_tasks' + where)
      .get(...params) as {n: number}).n;
    const rows = this.db.prepare(
      'SELECT id,client_id,user_hash,external_user_id,request_id,day,msg_sn,gateway_service_name,status,error_code,' +
      'created_at,updated_at,(result_text IS NOT NULL) AS has_result FROM institution_api_tasks' +
      where + ' ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?',
    ).all(...params, limit, offset) as Array<Pick<TaskRow,
      'id' | 'client_id' | 'user_hash' | 'external_user_id' | 'request_id' | 'day' | 'msg_sn' |
      'gateway_service_name' | 'status' | 'error_code' | 'created_at' | 'updated_at'> & {has_result: number}>;
    return {
      total,
      limit,
      offset,
      items: rows.map(row => ({
        ...this.adminBase(row),
        hasResult: row.has_result === 1,
      })),
    };
  }

  /** 仅管理员可读取完整排查结论；列表接口故意不查询 result_text；只读。 */
  detailAdmin(id: string) {
    const row = this.db.prepare('SELECT * FROM institution_api_tasks WHERE id=? AND created_at>=?')
      .get(id, this.retentionCutoff()) as TaskRow | undefined;
    if (!row) {
      throw new AuthProblem(404, 'INVESTIGATION_NOT_FOUND');
    }
    return {
      ...this.adminBase(row),
      result: row.status === 'SUCCEEDED' && row.result_text ? {summary: row.result_text} : null,
      // 附加最近一次查询证据诊断、任务最终判定原因与当前构建版本，供现场排障。
      queryEvidence: this.latestQueryEvidenceAdmin(id),
      decisionSummary: this.latestDecisionSummaryAdmin(id),
      buildInfo: workbenchBuildInfo(),
    };
  }

  /** 读取本任务最近一次 QUERY_EVIDENCE_DIAGNOSTIC 结构化内容；没有则返回 null。 */
  private latestQueryEvidenceAdmin(taskId: string) {
    const row = this.db.prepare(
      'SELECT detail FROM institution_api_task_events ' +
      'WHERE task_id=? AND event_type=? ORDER BY seq DESC LIMIT 1',
    ).get(taskId, DIAGNOSTIC_EVENT.QUERY_EVIDENCE_DIAGNOSTIC) as {detail?: string | null} | undefined;
    return parseQueryEvidenceDiagnostics(row?.detail);
  }

  /** R18-5：读取本任务最近一次终态判定来源与原因（不含敏感报文或原始输出）。 */
  private latestDecisionSummaryAdmin(taskId: string): DecisionSummary | null {
    const rows = this.db.prepare(
      'SELECT detail FROM institution_api_task_events ' +
      'WHERE task_id=? AND detail IS NOT NULL ORDER BY seq DESC LIMIT 20',
    ).all(taskId) as Array<{detail?: string | null}>;
    for (const row of rows) {
      const parsed = parseDecisionSummary(row.detail);
      if (parsed) return parsed;
    }
    return null;
  }

  /** 接口接入情况是使用观测统计，不是授权表；只读。 */
  usageAdmin() {
    const rows = this.db.prepare(
      "SELECT client_id,MAX(external_user_id) AS external_user_id,user_hash,COUNT(*) AS task_count," +
      "MIN(created_at) AS first_seen,MAX(created_at) AS last_seen," +
      "SUM(CASE WHEN status='SUCCEEDED' THEN 1 ELSE 0 END) AS succeeded " +
      'FROM institution_api_tasks WHERE created_at>=? GROUP BY client_id,user_hash ' +
      'ORDER BY last_seen DESC LIMIT 100',
    ).all(this.retentionCutoff()) as Array<{
      client_id: string;
      external_user_id: string | null;
      user_hash: string;
      task_count: number;
      first_seen: number;
      last_seen: number;
      succeeded: number;
    }>;
    return {
      authMode: 'NONE',
      platformIdentityVerified: false,
      platformAllowlistEnabled: false,
      retentionDays: INSTITUTION_LIMITS.RETENTION_DAYS,
      users: rows.map(row => ({
        clientId: row.client_id,
        externalUserId: row.external_user_id,
        userHash: row.user_hash.slice(0, 12),
        taskCount: row.task_count,
        successCount: row.succeeded,
        firstSeen: new Date(row.first_seen).toISOString(),
        lastSeen: new Date(row.last_seen).toISOString(),
      })),
    };
  }

  /** 查询是否还有待执行任务，可用于运维监测。 */
  hasQueued(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM institution_api_tasks WHERE status='QUEUED' AND created_at>=? LIMIT 1")
        .get(this.retentionCutoff()),
    );
  }

  /** 读取排队中的任务 ID（有界），用于配置不可用时写入明确诊断，避免无解释的 QUEUED。 */
  queuedTaskIds(limit = 50): string[] {
    return (this.db.prepare("SELECT id FROM institution_api_tasks WHERE status='QUEUED' " +
      'AND created_at>=? ORDER BY created_at,id LIMIT ?')
      .all(this.retentionCutoff(), limit) as Array<{id: string}>).map(row => row.id);
  }

  /**
   * 数据库层幂等预检：在读取 OpenCode 配置前识别已存在的同 requestId 任务。
   * 相同参数返回原任务；不同参数抛出 409，与 create() 的并发事务校验保持一致。
   */
  existingByRequest(
    clientId: string,
    userHash: string,
    requestId: string,
    day: string,
    msgSn: string,
    gatewayServiceName: string,
  ): TaskRow | undefined {
    const payloadHash = payloadHashFor(day, msgSn, gatewayServiceName);
    const row = this.db.prepare(
      'SELECT * FROM institution_api_tasks WHERE client_id=? AND user_hash=? AND request_id=?',
    ).get(clientId, userHash, requestId) as TaskRow | undefined;
    if (!row || row.created_at < this.retentionCutoff()) {
      return undefined;
    }
    if (row.payload_hash !== payloadHash) {
      throw new AuthProblem(409, 'REQUEST_ID_PAYLOAD_CONFLICT');
    }
    return row;
  }

  /**
   * 从队列领取最早的有效任务：QUEUED -> RUNNING。
   * Java 类比：带状态条件的 CAS 更新；只有 UPDATE changes===1 的调用者领取成功。
   * 领取时校验入队指纹：与当前启动配置不一致的排队任务明确 FAILED(RECOVERY_DRIFT)，
   * 不得按旧 Skill/模型上下文执行，也不得跳过其他有效任务。
   */
  take(fingerprint?: string): TaskRow | undefined {
    const selectQueued = this.db.prepare(
      "SELECT * FROM institution_api_tasks WHERE status='QUEUED' AND created_at>=? " +
      'ORDER BY created_at,id LIMIT 1',
    );
    const claim = this.db.prepare(
      "UPDATE institution_api_tasks SET status='RUNNING',delivery_stage=?,fingerprint=?,updated_at=?" +
      " WHERE id=? AND status='QUEUED'",
    );
    const cutoff = this.retentionCutoff();
    for (;;) {
      const row = selectQueued.get(cutoff) as TaskRow | undefined;
      if (!row) {
        return undefined;
      }
      if (row.fingerprint && fingerprint && row.fingerprint !== fingerprint) {
        this.failRecovery(row.id, INSTITUTION_ERROR_CODE.RECOVERY_DRIFT);
        continue;
      }
      const effectiveFingerprint = row.fingerprint ?? fingerprint ?? null;
      const changed = claim.run(TASK_DELIVERY_STAGE.CLAIMED, effectiveFingerprint, Date.now(), row.id);
      if (Number(changed.changes) !== 1) {
        continue;
      }
      this.recordDiagnostic(row.id, DIAGNOSTIC_EVENT.TASK_RUNNING);
      return {...row, status: 'RUNNING', delivery_stage: TASK_DELIVERY_STAGE.CLAIMED,
        fingerprint: effectiveFingerprint};
    }
  }

  /**
   * 失败工具/步骤/工作器事件额外包含安全处理后的错误诊断。
   * 原生事件 ID 去重，避免重复时间线。
   */
  appendEvent(taskId: string, eventType: string, level: 'INFO' | 'WARN' | 'ERROR' = 'INFO', detail?: string, nativeEventId?: string): void {
    // 所有诊断文本在写入 SQLite 前统一脱敏；SAFE_FAILURE_V1 的 JSON 体单独做
    // 结构化递归脱敏并保留完整 JSON 供管理员诊断解析，其余文本限制 1024 字符。
    let safeDetail: string | null = null;
    if (detail !== undefined) {
      if (detail.startsWith('SAFE_FAILURE_V1:')) {
        const safeBody = redactDiagnosticText(detail.slice('SAFE_FAILURE_V1:'.length));
        safeDetail = ('SAFE_FAILURE_V1:' + safeBody).slice(0, 140000);
      } else {
        safeDetail = redactDiagnosticText(detail).slice(0, 1024);
      }
    }
    this.db.prepare('INSERT OR IGNORE INTO institution_api_task_events ' +
      '(task_id,at,level,event_type,detail,native_event_id) VALUES (?,?,?,?,?,?)')
      .run(taskId, Date.now(), level, eventType, safeDetail, nativeEventId ?? null);
  }

  /** 生命周期写入与诊断存储相互独立。 */
  private recordDiagnostic(taskId: string, eventType: string, level: 'INFO' | 'WARN' | 'ERROR' = 'INFO', detail?: string): void {
    try {
      this.appendEvent(taskId, eventType, level, detail);
    } catch {
      // Best effort only.
    }
  }

  /** 最新事件在前；分页避免无界响应。 */
  eventsAdmin(taskId: string, offset: number, limit = 20) {
    const exists = this.db.prepare('SELECT 1 FROM institution_api_tasks WHERE id=? AND created_at>=?')
      .get(taskId, this.retentionCutoff());
    if (!exists) {
      throw new AuthProblem(404, 'INVESTIGATION_NOT_FOUND');
    }
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM institution_api_task_events WHERE task_id=?')
      .get(taskId) as {n: number}).n;
    const rows = this.db.prepare('SELECT seq,at,level,event_type,detail FROM institution_api_task_events ' +
      'WHERE task_id=? ORDER BY seq DESC LIMIT ? OFFSET ?')
      .all(taskId, limit, offset);
    return {
      taskId,
      total,
      offset,
      limit,
      items: rows.map(row => {
        const failure = decodeSafeFailure(row.detail);
        const eventType = String(row.event_type);
        return {
          seq: Number(row.seq),
          at: new Date(Number(row.at)).toISOString(),
          level: String(row.level),
          eventType,
          detail: failure ? (failure.toolName ?? null) : row.detail == null ? null : String(row.detail),
          failure,
          queryEvidence: eventType === DIAGNOSTIC_EVENT.QUERY_EVIDENCE_DIAGNOSTIC
            ? parseQueryEvidenceDiagnostics(row.detail) : null,
        };
      }),
    };
  }

  /**
   * 保存该任务对应的 OpenCode Session ID 并标记「可能已投递」，同时在同一事务写入独立的待回收关联。
   * 原 Session 创建后、Prompt 投递前就落盘阶段与标识：此后若进程崩溃，
   * 重启只能只读核对原 Session，绝不能重发 Prompt。
   * 待回收记录不设置外键，任务 7 天后被物理清理时仍保留，供后续原 Session 对账。
   */
  session(id: string, nativeId: string): void {
    const now = Date.now();
    this.transaction(() => {
      this.db.prepare("UPDATE institution_api_tasks " +
        "SET session_id=?,delivery_stage=?,prompt_sent_at=?,updated_at=? WHERE id=? AND status='RUNNING'")
        .run(nativeId, TASK_DELIVERY_STAGE.DISPATCHED, now, now, id);
      this.db.prepare("INSERT OR IGNORE INTO institution_api_session_cleanup " +
        "(task_id,session_id,owner_instance,status,created_at,due_at) VALUES (?,?,?,?,?,?)")
        .run(id, nativeId, this.serviceIdentity, CLEANUP_STATE.PENDING, now, now + RETENTION_MS);
    });
  }

  /** 读取待回收关联（运维与 API04 对账使用，不暴露给 B 平台）。 */
  cleanupCandidates(limit = 100): Array<{
    taskId: string; sessionId: string; ownerInstance: string; status: string; dueAt: number;
  }> {
    const rows = this.db.prepare(
      "SELECT task_id,session_id,owner_instance,status,due_at FROM institution_api_session_cleanup " +
      "WHERE status=? ORDER BY due_at LIMIT ?",
    ).all(CLEANUP_STATE.PENDING, limit) as Array<{
      task_id: string; session_id: string; owner_instance: string; status: string; due_at: number;
    }>;
    return rows.map(row => ({
      taskId: row.task_id,
      sessionId: row.session_id,
      ownerInstance: row.owner_instance,
      status: row.status,
      dueAt: row.due_at,
    }));
  }

  /** 标记待回收关联已处理；幂等更新。 */
  markCleanup(taskId: string, state: 'CLEANED' | 'UNRESOLVED'): void {
    this.db.prepare('UPDATE institution_api_session_cleanup SET status=? WHERE task_id=?').run(state, taskId);
  }

  /** 完成任务并写入最终结果；WHERE status='RUNNING' 防止覆盖已经终止的任务。 */
  finish(id: string, next: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', result: string | null, error: string | null): void {
    const saved = this.db.prepare("UPDATE institution_api_tasks " +
      "SET status=?,result_text=?,error_code=?,msg_sn='',delivery_stage=?,updated_at=?" +
      " WHERE id=? AND status='RUNNING'")
      .run(next, result, error, TASK_DELIVERY_STAGE.FINALIZED, Date.now(), id);
    if (Number(saved.changes) === 1) {
      this.recordDiagnostic(id, 'TASK_' + next, next === 'SUCCEEDED' ? 'INFO' : 'ERROR', error ?? undefined);
    }
  }

  /**
   * 查询重启后可参与分阶段对账的任务；不包含已落库终态和无指纹的旧版记录。
   * 有效期按 created_at 过滤，防止恢复多天前的陈旧排队任务。
   */
  recoverableTasks(minCreatedAt: number): TaskRow[] {
    return this.db.prepare(
      "SELECT * FROM institution_api_tasks " +
      "WHERE status IN ('QUEUED','RUNNING') " +
      "AND delivery_stage IN ('CLAIMED','DISPATCHED') " +
      "AND created_at >= ? ORDER BY created_at,id",
    ).all(minCreatedAt) as TaskRow[];
  }

  /** 可证明未投递且配置指纹一致：恢复到 QUEUED，沿用原任务 ID（不新建业务任务）。 */
  resetToQueued(id: string, fingerprint?: string): void {
    this.db.prepare("UPDATE institution_api_tasks SET status='QUEUED',error_code=NULL,delivery_stage=?," +
      "fingerprint=COALESCE(?,fingerprint),updated_at=?" +
      " WHERE id=? AND status IN ('QUEUED','RUNNING')")
      .run(TASK_DELIVERY_STAGE.CLAIMED, fingerprint ?? null, Date.now(), id);
  }

  /** 恢复校验不通过的统一终态写入：未投递可明确 FAILED，已投递或不可核实保持 UNKNOWN。 */
  private finalizeRecovery(id: string, next: 'FAILED' | 'UNKNOWN', errorCode: string): void {
    this.db.prepare("UPDATE institution_api_tasks SET status=?,error_code=?,delivery_stage=?,updated_at=?" +
      " WHERE id=? AND status IN ('QUEUED','RUNNING')")
      .run(next, errorCode, TASK_DELIVERY_STAGE.FINALIZED, Date.now(), id);
    this.recordDiagnostic(id, DIAGNOSTIC_EVENT.RECOVERY_ABORTED,
      next === 'FAILED' ? 'ERROR' : 'WARN', errorCode);
  }

  /** 恢复校验不通过：明确失败并给出可识别原因，禁止投递 Prompt。 */
  failRecovery(id: string, errorCode: string): void {
    this.finalizeRecovery(id, 'FAILED', errorCode);
  }

  /** 原 Session 核实失败或身份不符：保持 UNKNOWN，绝不重发 Prompt。 */
  markUnknownRecovery(id: string, errorCode: string): void {
    this.finalizeRecovery(id, 'UNKNOWN', errorCode);
  }

  /** 仅写入停机诊断事件，不改动任务状态；供 API06 分阶段恢复保留可恢复上下文。 */
  markStoppedDiagnostic(): void {
    try {
      this.db.prepare("INSERT INTO institution_api_task_events(task_id,at,level,event_type,detail) " +
        "SELECT id,?,'WARN','TASK_STOPPED','SERVER_STOPPED' FROM institution_api_tasks " +
        "WHERE status IN ('QUEUED','RUNNING')").run(Date.now());
    } catch {
      // 诊断写入失败不得阻断服务关闭。
    }
  }

  /**
   * 兼容旧版直接调用方：关闭时将未完成任务标记 UNKNOWN（不是 FAILED）。
   * 服务关闭不再调用本方法，而是保留 QUEUED/RUNNING 与 delivery_stage/fingerprint，
   * 由下次启动按投递阶段恢复或对账，避免把可证明未投递的任务误判为 UNKNOWN。
   */
  stopUnfinished(): void {
    this.markStoppedDiagnostic();
    this.db.prepare("UPDATE institution_api_tasks SET status='UNKNOWN',error_code=?,updated_at=?" +
      " WHERE status IN ('QUEUED','RUNNING')").run(INSTITUTION_ERROR_CODE.SERVER_STOPPED, Date.now());
  }

  /** 保存启动健康检查摘要（不关联单个任务，便于本机管理员排障；入库前脱敏）。 */
  setStartupHealth(eventType: string, level: 'INFO' | 'WARN' | 'ERROR', detail: string): void {
    this.db.prepare("INSERT INTO institution_api_settings(key,value) VALUES('startup_health',?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({at: Date.now(), eventType, level, detail: redactDiagnosticText(detail)}));
  }

  /** 读取最近一次启动健康检查摘要。 */
  getStartupHealth(): {at: number; eventType: string; level: string; detail: string} | null {
    const row = this.db.prepare("SELECT value FROM institution_api_settings WHERE key='startup_health'")
      .get() as {value: string} | undefined;
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.value) as {at: number; eventType: string; level: string; detail: string};
    } catch {
      return null;
    }
  }

  /** 释放 SQLite 文件句柄与定时清理器。 */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    try {
      this.db.prepare("DELETE FROM institution_api_settings WHERE key='active_instance' AND value=?")
        .run(this.lease);
    } finally {
      this.db.close();
    }
  }
}
