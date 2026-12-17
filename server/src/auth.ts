import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

// Who may call Claude's connector (/mcp), with the checks violin's and
// workout's connectors make (app-platform record 0193):
// 1. a bearer token signed by the platform's Pocket ID (its JWKS), with
//    iss = OIDC_ISSUER, aud = this app's MCP resource (so another app's
//    token is refused), unexpired;
// 2. Pocket ID's userinfo for the token (cached five minutes) names the same
//    subject and one of MCP_ALLOWED_GROUPS. Access tokens carry no groups.
// Any failure is an AuthError: a 401 naming the RFC 9728 metadata, so Claude
// knows where to sign in.

export const MCP_PATH = '/mcp';
export const METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;

export type McpSettings = {
  resource: string;
  issuer: string;
  allowedGroups: string[];
  audiences: string[];
  metadataUrl: string;
  appUrl: string;
};

const list = (v: string | undefined) =>
  String(v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

// null when the connector is off: any of APP_URL, OIDC_ISSUER and
// MCP_ALLOWED_GROUPS unset. The server then answers 404 on /mcp (fail closed).
export function mcpSettings(env: NodeJS.ProcessEnv = process.env): McpSettings | { missing: string[] } {
  const appUrl = (env.APP_URL ?? '').replace(/\/+$/, '');
  const issuer = env.OIDC_ISSUER ?? '';
  const allowedGroups = list(env.MCP_ALLOWED_GROUPS);
  const missing = (
    [
      ['APP_URL', appUrl],
      ['OIDC_ISSUER', issuer],
      ['MCP_ALLOWED_GROUPS', allowedGroups.length],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) return { missing };
  const resource = appUrl + MCP_PATH;
  return {
    resource,
    issuer,
    allowedGroups,
    audiences: [resource, ...list(env.MCP_EXTRA_AUDIENCES)],
    metadataUrl: appUrl + METADATA_PATH,
    appUrl,
  };
}

export class AuthError extends Error {}

export type Caller = { sub: string; groups: string[] };

type Discovery = { jwks_uri: string; userinfo_endpoint: string };

const CACHE_MS = 5 * 60 * 1000;

export class AccessCheck {
  private discovery: Discovery | null = null;
  private jwks: JWTVerifyGetKey | null = null;
  private cache = new Map<string, { until: number; info: Caller }>();
  private settings: McpSettings;
  private fetchImpl: typeof fetch;

  constructor(settings: McpSettings, fetchImpl: typeof fetch = fetch) {
    this.settings = settings;
    this.fetchImpl = fetchImpl;
  }

  private async config(): Promise<Discovery> {
    if (!this.discovery) {
      const url = `${this.settings.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
      const response = await this.fetchImpl(url);
      if (!response.ok) throw new Error(`discovery: ${response.status}`);
      const d = (await response.json()) as Partial<Discovery>;
      if (!d.jwks_uri || !d.userinfo_endpoint) throw new Error('discovery: no jwks_uri or userinfo_endpoint');
      this.discovery = d as Discovery;
      this.jwks = createRemoteJWKSet(new URL(d.jwks_uri));
    }
    return this.discovery;
  }

  async verify(authorization: string | undefined): Promise<Caller> {
    const match = /^Bearer\s+([A-Za-z0-9_\-.]+)$/.exec(authorization ?? '');
    if (!match) throw new AuthError('no bearer token');
    const token = match[1];
    const cfg = await this.config();
    let sub: string | undefined;
    try {
      const { payload } = await jwtVerify(token, this.jwks!, {
        issuer: this.settings.issuer,
        audience: this.settings.audiences,
        algorithms: ['RS256', 'ES256', 'EdDSA', 'PS256'],
      });
      sub = payload.sub;
    } catch (error) {
      throw new AuthError(`token refused: ${(error as { code?: string }).code ?? (error as Error).message}`);
    }
    if (!sub) throw new AuthError('token has no subject');
    const info = await this.userinfo(token, cfg.userinfo_endpoint);
    if (info.sub !== sub) throw new AuthError('userinfo subject differs');
    if (!info.groups.some((g) => this.settings.allowedGroups.includes(g))) {
      console.info(`MCP token for ${sub} refused: not in ${this.settings.allowedGroups.join(',')}`);
      throw new AuthError('not in an allowed group');
    }
    return info;
  }

  private async userinfo(token: string, endpoint: string): Promise<Caller> {
    const key = createHash('sha256').update(token).digest('hex');
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit.info;
    let info: Caller;
    try {
      const response = await this.fetchImpl(endpoint, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`userinfo: ${response.status}`);
      const j = (await response.json()) as { sub?: unknown; groups?: unknown };
      info = {
        sub: String(j.sub ?? ''),
        groups: Array.isArray(j.groups) ? j.groups.filter((g): g is string => typeof g === 'string') : [],
      };
    } catch (error) {
      console.warn(`MCP token refused: ${(error as Error).message}`);
      throw new AuthError('userinfo failed');
    }
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(key, { until: Date.now() + CACHE_MS, info });
    return info;
  }
}
