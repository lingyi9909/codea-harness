/**
 * 机构 B 平台接口访问边界配置（OM02）。
 *
 * 业务背景（已确认现状）：
 * - B 后端目前直接访问 Windows 工作台所在电脑的 IP 和网页端口；
 * - 首批升级必须保持这条兼容路径可用，不修改现有启动命令，也不要求先建设网关；
 * - 同时提供可配置的独立受限接口端口，仅开放创建与查询，便于用 Windows 防火墙
 *   按 B 后端来源 IP 限制访问，普通 LAN 客户端无法直连受限 API。
 *
 * Java 阅读提示：相当于 @ConfigurationProperties + 静态校验，启动时一次性解析，
 * 配置缺失或端口冲突显式报错，绝不静默回退到共享端口开放 B 接口。
 */
export const INSTITUTION_PORT_MODE = {
  /** 兼容模式：B 接口继续挂在网页端口，需由 Windows 防火墙限制来源。 */
  COMPATIBILITY: 'compatibility',
  /** 受限模式：网页端口关闭 B 路由，仅在独立端口开放创建与查询。 */
  RESTRICTED: 'restricted',
  /** 暂停模式：新旧端口均不提供 B 接口，保全已有任务与数据。 */
  DISABLED: 'disabled',
} as const;
export type InstitutionPortMode = (typeof INSTITUTION_PORT_MODE)[keyof typeof INSTITUTION_PORT_MODE];

export const INSTITUTION_AUTH_MODE = {
  /** 沿用 V1：不做应用层鉴权，依赖内网与防火墙准入。 */
  NONE: 'none',
  /** 受限端口可选的服务令牌鉴权，用于共享出口无法区分来源的场景。 */
  SERVICE_TOKEN: 'service-token',
} as const;
export type InstitutionAuthMode = (typeof INSTITUTION_AUTH_MODE)[keyof typeof INSTITUTION_AUTH_MODE];

/** R8：明文 HTTP 上拒绝使用服务令牌，返回明确错误码。 */
export const INSTITUTION_HTTPS_REQUIRED = 'INSTITUTION_HTTPS_REQUIRED';

export type InstitutionAccessConfig = {
  portMode: InstitutionPortMode;
  authMode: InstitutionAuthMode;
  restrictedPort: number | null;
  bindHost: string;
  /** IPv4 精确地址或 CIDR 网段；仅在受限端口生效。 */
  allowedSources: string[];
  /** 服务令牌摘要仅在内存中比较，不写入日志或数据库。 */
  serviceToken: string | null;
  /** 网页端口是否已与 B 接口隔离。 */
  sharedPortIsolated: boolean;
  /** R8：要求 HTTPS 传输；使用服务令牌时强制为 true。 */
  requireHttps: boolean;
  /** R8：受信任的 TLS 终止代理 IPv4/CIDR；仅其转发的 X-Forwarded-Proto: https 可信。 */
  tlsProxyIps: string[];
};

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOST_IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function ipv4ToUint32(ip: string): number | null {
  const match = IPV4.exec(ip);
  if (!match) {
    return null;
  }
  const parts = match.slice(1).map(Number);
  if (parts.some(part => part < 0 || part > 255)) {
    return null;
  }
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function parseSource(value: string): string | null {
  const trimmed = value.trim();
  const [address, prefixText] = trimmed.split('/');
  if (ipv4ToUint32(address) === null) {
    return null;
  }
  if (prefixText === undefined) {
    return address;
  }
  if (!/^\d{1,2}$/.test(prefixText) || Number(prefixText) > 32) {
    return null;
  }
  return address + '/' + Number(prefixText);
}

/** 校验受限端口的来源地址；trustProxy=false 保证 req.ip 为真实 TCP 对端。 */
export function isAllowedInstitutionSource(ip: string, allowedSources: readonly string[]): boolean {
  const normalized = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const client = ipv4ToUint32(normalized);
  if (client === null) {
    return false;
  }
  return allowedSources.some(source => {
    const [address, prefixText] = source.split('/');
    const network = ipv4ToUint32(address);
    if (network === null) {
      return false;
    }
    if (prefixText === undefined) {
      return client === network;
    }
    const prefix = Number(prefixText);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (client & mask) === (network & mask);
  });
}

/** 解析启动期访问边界配置；任一非法配置均显式抛错，禁止静默降级。 */
export function institutionAccessConfig(env: NodeJS.ProcessEnv = process.env): InstitutionAccessConfig {
  const modeText = (env.HARNESS_INSTITUTION_API_PORT_MODE ?? INSTITUTION_PORT_MODE.COMPATIBILITY).trim();
  const modes = Object.values(INSTITUTION_PORT_MODE) as string[];
  if (!modes.includes(modeText)) {
    throw new Error('INSTITUTION_API_PORT_MODE_INVALID');
  }
  const portMode = modeText as InstitutionPortMode;
  const authText = (env.HARNESS_INSTITUTION_API_AUTH_MODE ?? INSTITUTION_AUTH_MODE.NONE).trim();
  const authModes = Object.values(INSTITUTION_AUTH_MODE) as string[];
  if (!authModes.includes(authText)) {
    throw new Error('INSTITUTION_API_AUTH_MODE_INVALID');
  }
  const authMode = authText as InstitutionAuthMode;
  const serviceToken = env.HARNESS_INSTITUTION_API_SERVICE_TOKEN?.trim() || null;
  if (authMode === INSTITUTION_AUTH_MODE.SERVICE_TOKEN && (!serviceToken || serviceToken.length < 16)) {
    throw new Error('INSTITUTION_API_SERVICE_TOKEN_REQUIRED');
  }
  const allowedSources = (env.HARNESS_INSTITUTION_API_ALLOWED_IPS ?? '')
    .split(',').map(parseSource).filter((item): item is string => Boolean(item));
  const rawSources = (env.HARNESS_INSTITUTION_API_ALLOWED_IPS ?? '').split(',').map(item => item.trim()).filter(Boolean);
  if (rawSources.length !== allowedSources.length) {
    throw new Error('INSTITUTION_API_ALLOWED_IPS_INVALID');
  }
  // R8：服务令牌通过 Authorization: Bearer 传输，必须处于 HTTPS 之下；
  // 也允许无令牌场景显式开启 HARNESS_INSTITUTION_API_REQUIRE_HTTPS=1。
  const httpsFlag = (env.HARNESS_INSTITUTION_API_REQUIRE_HTTPS ?? '').trim();
  if (httpsFlag && httpsFlag !== '0' && httpsFlag !== '1') {
    throw new Error('INSTITUTION_API_REQUIRE_HTTPS_INVALID');
  }
  const requireHttps = authMode === INSTITUTION_AUTH_MODE.SERVICE_TOKEN || httpsFlag === '1';
  const rawTlsProxies = (env.HARNESS_INSTITUTION_API_TLS_PROXY_IPS ?? '')
    .split(',').map(item => item.trim()).filter(Boolean);
  const tlsProxyIps = rawTlsProxies.map(parseSource).filter((item): item is string => Boolean(item));
  if (rawTlsProxies.length !== tlsProxyIps.length) {
    throw new Error('INSTITUTION_API_TLS_PROXY_IPS_INVALID');
  }
  // 没有配置可信 TLS 终止代理时，明文 HTTP 无法转为 HTTPS；显式拒绝启动，
  // 避免服务令牌在局域网明文传输或配置出一个永远无法访问的接口。
  if (requireHttps && tlsProxyIps.length === 0) {
    throw new Error('INSTITUTION_API_TLS_PROXY_REQUIRED');
  }

  let restrictedPort: number | null = null;
  let bindHost = '0.0.0.0';
  if (portMode === INSTITUTION_PORT_MODE.RESTRICTED) {
    const portText = env.HARNESS_INSTITUTION_API_PORT?.trim() ?? '';
    if (!/^\d{4,5}$/.test(portText)) {
      throw new Error('INSTITUTION_API_PORT_REQUIRED');
    }
    restrictedPort = Number(portText);
    if (restrictedPort < 1024 || restrictedPort > 65535) {
      throw new Error('INSTITUTION_API_PORT_INVALID');
    }
    bindHost = (env.HARNESS_INSTITUTION_API_BIND?.trim() || '0.0.0.0');
    if (!HOST_IPV4.test(bindHost) || ipv4ToUint32(bindHost) === null) {
      throw new Error('INSTITUTION_API_BIND_INVALID');
    }
    // 受限端口必须至少配置来源 IP 白名单或服务令牌之一，否则普通 LAN 客户端可直接调用。
    if (!allowedSources.length && authMode !== INSTITUTION_AUTH_MODE.SERVICE_TOKEN) {
      throw new Error('INSTITUTION_API_SOURCE_POLICY_REQUIRED');
    }
  }
  return {
    portMode,
    authMode,
    restrictedPort,
    bindHost,
    allowedSources,
    serviceToken,
    sharedPortIsolated: portMode !== INSTITUTION_PORT_MODE.COMPATIBILITY,
    requireHttps,
    tlsProxyIps,
  };
}
