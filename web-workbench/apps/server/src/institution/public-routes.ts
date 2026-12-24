/**
 * B 平台对外两条路由（POST 创建 / GET 查询）与受限端口准入控制（OM02）。
 *
 * 设计原因：
 * - 兼容模式与独立受限端口必须复用同一份路由实现，才能共用同一个任务管理器、
 *   幂等域、SQLite 租约和 V1 响应字段，绝不出现两套业务校验。
 * - 受限端口只挂载这两条路由，不提供管理接口、嵌入页或静态页面；
 *   trustProxy=false，来源判定只认真实 TCP 对端 IP，不信任 X-Forwarded-For
 *   或 B 自报的 X-Workbench-User-Id。
 */
import {createHash, timingSafeEqual, randomUUID} from 'node:crypto';
import Fastify, {type FastifyInstance, type FastifyRequest} from 'fastify';
import {AuthProblem} from '../auth.ts';
import {
  API_ROOT,
  institutionDayRange,
  taskIdPattern,
  validId,
} from './request-contract.ts';
import {
  INSTITUTION_AUTH_MODE,
  isAllowedInstitutionSource,
  type InstitutionAccessConfig,
} from './access-config.ts';
import type {InstitutionIntegration} from '../institution-integration.ts';

/** 服务令牌按摘要做恒定时间比较，日志与数据库均不保存令牌明文。 */
function matchesServiceToken(headerValue: string | undefined, expected: string): boolean {
  if (typeof headerValue !== 'string') {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match) {
    return false;
  }
  const actual = createHash('sha256').update(match[1]).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actual, wanted);
}

/** 受限端口的准入检查：来源 IP 白名单和服务令牌可叠加，缺一不可。 */
export function enforceInstitutionAccess(req: FastifyRequest, access: InstitutionAccessConfig): void {
  if (access.allowedSources.length && !isAllowedInstitutionSource(req.ip, access.allowedSources)) {
    throw new AuthProblem(403, 'INSTITUTION_SOURCE_FORBIDDEN');
  }
  if (access.authMode === INSTITUTION_AUTH_MODE.SERVICE_TOKEN &&
    !matchesServiceToken(req.headers.authorization, access.serviceToken ?? '')) {
    throw new AuthProblem(401, 'INSTITUTION_SERVICE_AUTH_REQUIRED');
  }
}

/** 在指定 Fastify 实例上注册 V1 创建与查询路由；两个端口共用此实现。 */
export function registerInstitutionPublicRoutes(
  app: FastifyInstance,
  requireManager: () => InstitutionIntegration,
  access?: InstitutionAccessConfig,
): void {
  if (access) {
    app.addHook('preHandler', async req => enforceInstitutionAccess(req, access));
  }
  app.post<{Body: {date: string; msgSn: string; requestId: string; gatewayServiceName: string}}>(API_ROOT, {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['date', 'msgSn', 'requestId', 'gatewayServiceName'],
        properties: {
          date: {type: 'string', minLength: 10, maxLength: 10},
          msgSn: {type: 'string', minLength: 1, maxLength: 256},
          requestId: {type: 'string', minLength: 1, maxLength: 128},
          gatewayServiceName: {type: 'string', minLength: 1, maxLength: 256},
        },
      },
    },
  }, async (req, reply) => {
    const service = requireManager();
    const user = service.ownerFor(req);
    const {date, msgSn, requestId, gatewayServiceName} = req.body;
    institutionDayRange(date);
    if (typeof msgSn !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(msgSn) ||
      typeof requestId !== 'string' || !validId(requestId) ||
      typeof gatewayServiceName !== 'string' || !gatewayServiceName.trim() ||
      /[\u0000-\u001f\u007f-\u009f]/.test(gatewayServiceName)) {
      throw new AuthProblem(400, 'INSTITUTION_PARAMETERS_INVALID');
    }
    const result = service.create(
      user, requestId, date, msgSn, gatewayServiceName.trim(),
      req.headers['x-workbench-user-id'] as string,
    );
    return reply.code(result.created ? 202 : 200).header('Cache-Control', 'no-store')
      .send({data: result.data, requestId: randomUUID()});
  });
  app.get<{Params: {id: string}}>(API_ROOT + '/:id', async (req, reply) => {
    const service = requireManager();
    const user = service.ownerFor(req);
    const id = req.params.id;
    if (!taskIdPattern.test(id)) {
      throw new AuthProblem(404, 'INVESTIGATION_NOT_FOUND');
    }
    return reply.header('Cache-Control', 'no-store')
      .send({data: service.get(user, id), requestId: randomUUID()});
  });
}

/**
 * 创建仅开放创建与查询的独立受限端口实例。
 * 与主实例共享 requireManager()，因此共用同一任务管理器、租约与幂等域；
 * 端口没有静态资源、管理接口或嵌入页，故障返回与主服务一致的 JSON 结构。
 */
export function createRestrictedInstitutionApp(
  requireManager: () => InstitutionIntegration,
  access: InstitutionAccessConfig,
): FastifyInstance {
  const app = Fastify({logger: false, bodyLimit: 32768, trustProxy: false});
  app.setErrorHandler((error, _req, reply) => {
    const problem = error instanceof AuthProblem ? error : null;
    const status = problem?.status ?? (typeof error.statusCode === 'number' && error.statusCode < 500
      ? error.statusCode : 503);
    const code = problem?.code ?? 'SERVICE_UNAVAILABLE';
    reply.status(status).send({error: {code, message: code, retryable: status >= 500, details: {}},
      requestId: randomUUID()});
  });
  registerInstitutionPublicRoutes(app, requireManager, access);
  return app;
}
