/**
 * C 本机管理员路由（P1-4：由 institution-integration.ts 拆出）。
 *
 * 业务背景：
 * - 本机管理员接口的鉴权口径与 B 平台完全不同：真实回环地址 + 登录会话 + editors 名单，
 *   PATCH 还要求 CSRF；B 自报的 X-Workbench-User-Id 绝不参与管理员身份判定。
 * - 将路由注册从调度服务中独立出来，使 InstitutionIntegration 专注任务生命周期与调度，
 *   本模块按 Spring @RestController 风格集中声明只读统计、日志与并发档位接口。
 */
import {randomUUID} from 'node:crypto';
import type {FastifyInstance, FastifyRequest} from 'fastify';
import {AuthProblem} from '../auth.ts';
import type {InstitutionIntegrationDeps} from '../institution-integration.ts';
import type {InstitutionIntegration} from '../institution-integration.ts';
import type {InstitutionTaskStore, TaskStatus} from '../institution-task-store.ts';
import {validConcurrency} from '../institution-task-store.ts';
import {ADMIN_ROOT, taskIdPattern, validId} from './request-contract.ts';
import type {InstitutionAccessConfig} from './access-config.ts';
import type {InstitutionStartupHealth} from './startup.ts';

const ADMIN_STATUSES: readonly TaskStatus[] = ['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'];

export type InstitutionAdminRouteContext = {
  deps: InstitutionIntegrationDeps;
  access: InstitutionAccessConfig;
  getManager: () => InstitutionIntegration | undefined;
  requireManager: () => InstitutionIntegration;
  getStore: () => InstitutionTaskStore | undefined;
  getHealth: () => InstitutionStartupHealth;
};

function parseAdminOffset(value: string): number {
  if (!/^[0-9]{1,7}$/.test(String(value)) || Number(value) > 1000000) {
    throw new AuthProblem(400, 'INSTITUTION_TASK_FILTER_INVALID');
  }
  return Number(value);
}

function parseAdminLimit(value: string): number {
  if (!['20', '50', '100'].includes(value)) {
    throw new AuthProblem(400, 'INSTITUTION_TASK_FILTER_INVALID');
  }
  return Number(value);
}

/** 注册全部 C 本机管理员接口；所有响应均设置 no-store，避免诊断信息被浏览器缓存。 */
export async function registerInstitutionAdminRoutes(
  app: FastifyInstance,
  ctx: InstitutionAdminRouteContext,
): Promise<void> {
  const {deps, access, getManager, requireManager, getStore, getHealth} = ctx;

  const authorizeAdmin = (req: FastifyRequest, mutating = false): void => {
    if (!deps.auth.isLocal(req) || !deps.auth.origin(req)) {
      throw new AuthProblem(403, 'CONFIG_LOCAL_ONLY');
    }
    const session = mutating ? deps.auth.mutation(req) : deps.auth.session(req);
    // Admin rights depend on a valid local Cookie plus the editor ACL, not a
    // shared user.json which another self-registered visitor can overwrite.
    if (session.scope === 'lan' || !session.profile || !session.ownerId.startsWith('local:')) {
      throw new AuthProblem(401, 'PROFILE_LOGIN_REQUIRED');
    }
    if (!deps.sceneConfig.canEdit(session.profile.name)) {
      throw new AuthProblem(403, 'SCENE_CONFIG_EDIT_FORBIDDEN');
    }
  };

  // 本机管理员可查看启动检查结果、租约异常与共享端口隔离状态，便于现场排障。
  app.get('/api/v1/institution-startup-health', async (req, reply) => {
    authorizeAdmin(req);
    const manager = getManager();
    const liveHealth = manager ? manager.startupHealth(getHealth()) : getHealth();
    return reply.header('Cache-Control', 'no-store').send({
      data: {
        ...liveHealth,
        lastStartupHealth: getStore()?.getStartupHealth() ?? null,
      },
      requestId: randomUUID(),
    });
  });

  app.get('/api/v1/institution-access', async (req, reply) => {
    authorizeAdmin(req);
    return reply.header('Cache-Control', 'no-store')
      .send({data: requireManager().usageAdmin(access), requestId: randomUUID()});
  });

  app.get('/api/v1/institution-concurrency', async (req, reply) => {
    authorizeAdmin(req);
    return reply.header('Cache-Control', 'no-store')
      .send({data: requireManager().concurrencyStatus(), requestId: randomUUID()});
  });

  // Fastify 的 <{Body:...}> 相当于声明 Request DTO，schema 是运行时 JSON 校验。
  app.patch<{Body: {maxConcurrency: number}}>('/api/v1/institution-concurrency', {
    schema: {
      body: {
        type: 'object',
        required: ['maxConcurrency'],
        additionalProperties: false,
        properties: {maxConcurrency: {type: 'integer', enum: [3, 5, 10, 15]}},
      },
    },
  }, async (req, reply) => {
    authorizeAdmin(req, true);
    if (!validConcurrency(req.body.maxConcurrency)) {
      throw new AuthProblem(400, 'INSTITUTION_CONCURRENCY_INVALID');
    }
    return reply.header('Cache-Control', 'no-store')
      .send({data: requireManager().setConcurrency(req.body.maxConcurrency), requestId: randomUUID()});
  });

  app.get<{Querystring: {q?: string; offset?: string; limit?: string}}>(
    ADMIN_ROOT + '/users', async (req, reply) => {
      authorizeAdmin(req);
      const {q = '', offset = '0', limit = '50'} = req.query;
      if (q && !validId(q)) {
        throw new AuthProblem(400, 'INSTITUTION_TASK_FILTER_INVALID');
      }
      return reply.header('Cache-Control', 'no-store').send({
        data: requireManager().groupsAdmin(q || undefined, parseAdminOffset(offset), parseAdminLimit(limit)),
        requestId: randomUUID(),
      });
    });

  app.get<{Querystring: {status?: string; q?: string; offset?: string; limit?: string; userHash?: string}}>(
    ADMIN_ROOT, async (req, reply) => {
      authorizeAdmin(req);
      const {status: state = 'ALL', q = '', offset = '0', limit = '50', userHash} = req.query;
      if (state !== 'ALL' && !ADMIN_STATUSES.includes(state as TaskStatus)) {
        throw new AuthProblem(400, 'INSTITUTION_TASK_FILTER_INVALID');
      }
      if ((q && !validId(q)) || (userHash && !/^[a-f0-9]{64}$/.test(userHash))) {
        throw new AuthProblem(400, 'INSTITUTION_TASK_FILTER_INVALID');
      }
      return reply.header('Cache-Control', 'no-store').send({
        data: requireManager().listAdmin(
          state === 'ALL' ? undefined : state as TaskStatus,
          q || undefined,
          parseAdminOffset(offset),
          userHash,
          parseAdminLimit(limit),
        ),
        requestId: randomUUID(),
      });
    });

  // Logs are admin-only, paginated and never exposed by platform B's GET.
  app.get<{Params: {id: string}; Querystring: {offset?: string; limit?: string}}>(
    ADMIN_ROOT + '/:id/logs', async (req, reply) => {
      authorizeAdmin(req);
      if (!taskIdPattern.test(req.params.id)) {
        throw new AuthProblem(404, 'INVESTIGATION_NOT_FOUND');
      }
      const {offset = '0', limit = '20'} = req.query;
      return reply.header('Cache-Control', 'no-store').send({
        data: requireManager().eventsAdmin(
          req.params.id, parseAdminOffset(offset), parseAdminLimit(limit)),
        requestId: randomUUID(),
      });
    });

  app.get<{Params: {id: string}}>(ADMIN_ROOT + '/:id', async (req, reply) => {
    authorizeAdmin(req);
    if (!taskIdPattern.test(req.params.id)) {
      throw new AuthProblem(404, 'INVESTIGATION_NOT_FOUND');
    }
    return reply.header('Cache-Control', 'no-store')
      .send({data: requireManager().detailAdmin(req.params.id), requestId: randomUUID()});
  });
}
