import { CanActivate, createParamDecorator, ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { can, Permission, PlatformRole, Role, ROLES } from '../../contracts/src';
import { AppConfig, CONFIG } from './config';
import { currentContext } from './context';
import { AppError, Forbidden, Unauthorized } from './errors';
import { safeEqual } from './crypto';

/** Access token claims. `ws` maps workspace id -> role; tokens are short-lived, so a role change applies on the next refresh. */
export interface AccessClaims { sub: string; name: string; ws: Record<string, Role>; jti: string; pr?: PlatformRole }
export interface AuthUser { id: string; name: string; workspaces: Record<string, Role>; platformRole?: PlatformRole }

@Injectable()
export class JwtTokens {
  constructor(@Inject(CONFIG) private readonly cfg: AppConfig) {}

  signAccess(user: { id: string; name: string }, ws: Record<string, Role>, platformRole?: PlatformRole): string {
    if (!this.cfg.jwtPrivateKey) throw new Error('This service is not allowed to sign tokens.');
    return jwt.sign({ name: user.name, ws, ...(platformRole ? { pr: platformRole } : {}) }, this.cfg.jwtPrivateKey, {
      algorithm: 'RS256', subject: user.id, issuer: this.cfg.jwtIssuer, audience: this.cfg.jwtAudience,
      expiresIn: this.cfg.accessTtlSec, jwtid: randomUUID(), keyid: 'k1'
    });
  }

  verifyAccess(token: string): AccessClaims {
    try {
      // The algorithm list is pinned so an attacker cannot switch to HS256 using the public key as a secret.
      return jwt.verify(token, this.cfg.jwtPublicKey, { algorithms: ['RS256'], issuer: this.cfg.jwtIssuer, audience: this.cfg.jwtAudience, clockTolerance: 5 }) as AccessClaims;
    } catch (e: any) {
      throw new AppError(401, e?.name === 'TokenExpiredError' ? 'token_expired' : 'invalid_token', 'Sign in again to continue.');
    }
  }
}

export const IS_PUBLIC = 'mx:public';
export const IS_INTERNAL = 'mx:internal';
export const REQUIRED_PERMISSION = 'mx:permission';
export const NEEDS_WORKSPACE = 'mx:workspace';
export const REQUIRED_PLATFORM = 'mx:platform';

/**
 * Platform-only route (super admin / admin). Anyone else, including every workspace Owner, gets a plain 404 so the
 * route does not even reveal that it exists. Services must still re-read the role from the database before acting.
 */
export const RequirePlatformRole = (...roles: PlatformRole[]) => SetMetadata(REQUIRED_PLATFORM, roles);

/** No sign-in needed (login, register, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Service-to-service only; requires the shared internal key. The gateway refuses /internal/* from outside. */
export const Internal = () => SetMetadata(IS_INTERNAL, true);
/** Requires X-Workspace-Id, membership of that workspace and the given permission. */
export const RequirePermission = (p: Permission) => SetMetadata(REQUIRED_PERMISSION, p);
/** Requires X-Workspace-Id and membership, any role. */
export const WorkspaceScoped = () => SetMetadata(NEEDS_WORKSPACE, true);

const WS_ID = /^ws_[a-f0-9]{24}$/;

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly tokens: JwtTokens, @Inject(CONFIG) private readonly cfg: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser; workspaceId?: string; role?: Role; internal?: boolean }>();

    if (this.reflector.getAllAndOverride<boolean>(IS_INTERNAL, targets)) {
      const key = req.headers['x-internal-key'];
      if (typeof key !== 'string' || !safeEqual(key, this.cfg.internalApiKey)) throw Unauthorized('Internal endpoint.');
      req.internal = true;
      return true;
    }
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw Unauthorized();
    const claims = this.tokens.verifyAccess(token);
    req.user = { id: claims.sub, name: claims.name, workspaces: claims.ws || {} };
    const c = currentContext();
    if (c) { c.userId = claims.sub; c.userName = claims.name; }

    const platform = this.reflector.getAllAndOverride<PlatformRole[]>(REQUIRED_PLATFORM, targets);
    if (platform) {
      if (!claims.pr || !platform.includes(claims.pr)) throw new AppError(404, 'not_found', 'Not found.');
      req.user.platformRole = claims.pr;
      return true;
    }

    const perm = this.reflector.getAllAndOverride<Permission>(REQUIRED_PERMISSION, targets);
    const needsWs = perm || this.reflector.getAllAndOverride<boolean>(NEEDS_WORKSPACE, targets);
    if (!needsWs) return true;

    const wsId = req.headers['x-workspace-id'];
    if (typeof wsId !== 'string' || !WS_ID.test(wsId)) throw new AppError(400, 'workspace_required', 'Send the X-Workspace-Id header.');
    const role = req.user.workspaces[wsId];
    // Not a member and member without permission look different on purpose: 404 hides that the workspace exists.
    if (!role || !ROLES.includes(role)) throw new AppError(404, 'not_found', 'Workspace was not found.');
    if (perm && !can(role, perm)) throw Forbidden(`Your role (${role}) cannot do this.`);
    req.workspaceId = wsId;
    req.role = role;
    if (c) { c.workspaceId = wsId; c.role = role; }
    return true;
  }
}

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user);
export const WorkspaceId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const id = ctx.switchToHttp().getRequest().workspaceId;
  if (!id) throw new Error('WorkspaceId used on a route without @RequirePermission or @WorkspaceScoped');
  return id;
});
export const CurrentRole = createParamDecorator((_: unknown, ctx: ExecutionContext): Role => ctx.switchToHttp().getRequest().role);
