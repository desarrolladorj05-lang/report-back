import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { ConfigType } from "@nestjs/config";
import * as bcrypt from "bcryptjs";
import { DataSource, EntityManager, ILike } from "typeorm";
import { TenantDataSourceFactory } from "src/config/tenancy/tenant-ds.factory";
import {
  ResolvedTenant,
  TenantResolverService,
} from "src/config/tenancy/tenant-resolver.service";
import { user_auth } from "src/users/user.entity";
import { SSemUserModule } from "src/users/user_module.entity";
import { appConfig } from "src/config/app.config";

type RequestContext = { ipAddress?: string; userAgent?: string };
type AuthTokenPayload = {
  sub: string;
  username?: string;
  tenantId: string;
  sid: string;
  tokenType: "access" | "refresh";
  modules?: Array<{ id: number; code: string; name: string; route: string }>;
};

@Injectable()
export class AuthService {
  constructor(
    private readonly tenantResolver: TenantResolverService,
    private readonly tenantDataSourceFactory: TenantDataSourceFactory,
    private readonly jwtService: JwtService,
    @Inject(appConfig.KEY)
    private readonly config: ConfigType<typeof appConfig>,
  ) {}

  async validateUser(
    username: string,
    password: string,
    clientOrigin?: string,
  ): Promise<any> {
    const tenant = await this.tenantResolver.resolveForLogin(clientOrigin);
    const dataSource = await this.tenantDataSourceFactory.get();
    const userRepository = dataSource.getRepository(user_auth);
    const user = await userRepository.findOne({
      where: { username: ILike(username.trim()), is_active: true },
      select: ["id_user", "username", "password", "alias", "is_active"],
    });

    if (!user || !(await bcrypt.compare(password, user.password))) return null;
    return this.buildAuthorizedUser(dataSource, user, tenant);
  }

  async login(
    username: string,
    password: string,
    clientOrigin?: string,
    requestContext: RequestContext = {},
  ) {
    const user = await this.validateUser(username, password, clientOrigin);
    const dataSource = await this.tenantDataSourceFactory.get();
    if (!user) {
      await this.recordLoginAttempt(
        dataSource,
        username,
        null,
        false,
        "INVALID_CREDENTIALS",
        requestContext,
      );
      throw new UnauthorizedException("Credenciales invalidas.");
    }

    const sessionId = randomUUID();
    const familyId = randomUUID();
    const tokenPair = await this.issueTokenPair(user, sessionId);
    await dataSource.transaction(async (manager) => {
      await manager.query(
        `INSERT INTO public.report_auth_sessions
          (id, user_id, tenant_id, status, expires_at, ip_address, user_agent)
         VALUES ($1, $2, $3, 'ACTIVE', $4, $5, $6)`,
        [
          sessionId,
          user.id_user,
          user.tenantId,
          tokenPair.refreshExpiresAt,
          requestContext.ipAddress ?? null,
          requestContext.userAgent ?? null,
        ],
      );
      await this.insertRefreshToken(manager, {
        sessionId,
        userId: user.id_user,
        familyId,
        token: tokenPair.refreshToken,
        expiresAt: tokenPair.refreshExpiresAt,
        requestContext,
      });
      await manager.query(
        `INSERT INTO public.report_auth_login_attempts
          (username, user_id, succeeded, ip_address, user_agent)
         VALUES ($1, $2, true, $3, $4)`,
        [
          username.trim(),
          user.id_user,
          requestContext.ipAddress ?? null,
          requestContext.userAgent ?? null,
        ],
      );
    });

    return { ...tokenPair, user };
  }

  async refresh(
    refreshToken: string | undefined,
    requestContext: RequestContext = {},
  ) {
    const payload = await this.verifyRefreshToken(refreshToken);
    const tenant = await this.tenantResolver.resolveById(payload.tenantId);
    const dataSource = await this.tenantDataSourceFactory.get();
    const user = await this.findAuthorizedUserById(
      dataSource,
      payload.sub,
      tenant,
    );
    const currentHash = this.hashToken(refreshToken!);
    const outcome = await dataSource.transaction(async (manager) => {
      const rows = await manager.query(
        `SELECT rt.id, rt.session_id, rt.user_id, rt.family_id,
                rt.status AS token_status, rt.expires_at AS token_expires_at,
                sess.status AS session_status, sess.expires_at AS session_expires_at
         FROM public.report_auth_refresh_tokens AS rt
         JOIN public.report_auth_sessions AS sess ON sess.id = rt.session_id
         WHERE rt.token_hash = $1 AND rt.jti = $2 AND rt.session_id = $3
         FOR UPDATE OF rt, sess`,
        [currentHash, payload.jti, payload.sid],
      );
      const current = rows[0];
      if (!current) return { kind: "invalid" as const };

      if (current.token_status !== "ACTIVE") {
        if (current.token_status === "USED") {
          await manager.query(
            `UPDATE public.report_auth_sessions
             SET status = 'REVOKED', revoked_at = now(), revoked_reason = 'REFRESH_TOKEN_REUSE'
             WHERE id = $1 AND status = 'ACTIVE'`,
            [current.session_id],
          );
          await manager.query(
            `UPDATE public.report_auth_refresh_tokens
             SET status = 'REVOKED', revoked_at = now()
             WHERE session_id = $1 AND status = 'ACTIVE'`,
            [current.session_id],
          );
          return { kind: "reuse" as const };
        }
        return { kind: "invalid" as const };
      }
      if (
        current.session_status !== "ACTIVE" ||
        new Date(current.token_expires_at).getTime() <= Date.now() ||
        new Date(current.session_expires_at).getTime() <= Date.now()
      ) {
        return { kind: "invalid" as const };
      }

      const next = await this.issueTokenPair(user, payload.sid);
      const nextTokenId = randomUUID();
      const nextJti = this.getJti(next.refreshToken);
      await manager.query(
        `INSERT INTO public.report_auth_refresh_tokens
          (id, session_id, user_id, token_hash, jti, family_id, parent_id, status,
           expires_at, ip_address, user_agent)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8, $9, $10)`,
        [
          nextTokenId,
          payload.sid,
          user.id_user,
          this.hashToken(next.refreshToken),
          nextJti,
          current.family_id,
          current.id,
          next.refreshExpiresAt,
          requestContext.ipAddress ?? null,
          requestContext.userAgent ?? null,
        ],
      );
      await manager.query(
        `UPDATE public.report_auth_refresh_tokens
         SET status = 'USED', used_at = now(), replaced_by_id = $2
         WHERE id = $1 AND status = 'ACTIVE'`,
        [current.id, nextTokenId],
      );
      await manager.query(
        `UPDATE public.report_auth_sessions
         SET expires_at = $2, last_activity_at = now(), ip_address = $3, user_agent = $4
         WHERE id = $1 AND status = 'ACTIVE'`,
        [
          payload.sid,
          next.refreshExpiresAt,
          requestContext.ipAddress ?? null,
          requestContext.userAgent ?? null,
        ],
      );
      return { kind: "ok" as const, tokens: next };
    });

    if (outcome.kind !== "ok")
      throw new UnauthorizedException("Refresh token invalido.");
    return { ...outcome.tokens, user };
  }

  async logout(refreshToken?: string) {
    if (!refreshToken) return;
    let payload: AuthTokenPayload & { jti: string };
    try {
      payload = await this.verifyRefreshToken(refreshToken);
    } catch {
      return;
    }
    await this.tenantResolver.resolveById(payload.tenantId);
    const dataSource = await this.tenantDataSourceFactory.get();
    await dataSource.transaction(async (manager) => {
      await manager.query(
        `UPDATE public.report_auth_sessions
         SET status = 'REVOKED', revoked_at = now(), revoked_reason = 'USER_LOGOUT'
         WHERE id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
        [payload.sid, payload.sub],
      );
      await manager.query(
        `UPDATE public.report_auth_refresh_tokens
         SET status = 'REVOKED', revoked_at = now()
         WHERE session_id = $1 AND status = 'ACTIVE'`,
        [payload.sid],
      );
    });
  }

  private async buildAuthorizedUser(
    dataSource: DataSource,
    user: any,
    tenant: ResolvedTenant,
  ) {
    const permissions = await dataSource.getRepository(SSemUserModule).find({
      where: { user_id: user.id_user, isActive: true },
      relations: ["module"],
    });
    const hasAccess = permissions.some(
      (permission) =>
        Number(permission.moduleId) === 2 ||
        permission.module?.code === "MANAGEMENT_REPORT",
    );
    if (!hasAccess) {
      throw new UnauthorizedException(
        "Acceso denegado. El usuario no cuenta con los permisos necesarios.",
      );
    }
    const { password: _password, ...result } = user;
    return {
      ...result,
      tenantId: tenant.id,
      modules: permissions.map((permission) => ({
        id: permission.module.id_module,
        code: permission.module.code,
        name: permission.module.name,
        route: permission.module.route,
      })),
    };
  }

  private async findAuthorizedUserById(
    dataSource: DataSource,
    userId: string,
    tenant: ResolvedTenant,
  ) {
    const user = await dataSource.getRepository(user_auth).findOne({
      where: { id_user: userId, is_active: true },
      select: ["id_user", "username", "alias", "is_active"],
    });
    if (!user) throw new UnauthorizedException("Usuario no autorizado.");
    return this.buildAuthorizedUser(dataSource, user, tenant);
  }

  private async issueTokenPair(user: any, sessionId: string) {
    const refreshJti = randomUUID();
    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync({
        username: user.username,
        sub: user.id_user,
        tenantId: user.tenantId,
        modules: user.modules ?? [],
        sid: sessionId,
        tokenType: "access",
      }),
      this.jwtService.signAsync(
        {
          sub: user.id_user,
          tenantId: user.tenantId,
          sid: sessionId,
          tokenType: "refresh",
        },
        {
          secret: this.config.auth.JWT_REFRESH_SECRET,
          expiresIn: this.config.auth.JWT_REFRESH_EXPIRATION as any,
          jwtid: refreshJti,
        },
      ),
    ]);
    const claims = this.jwtService.decode(refreshToken) as {
      exp?: number;
    } | null;
    if (!claims?.exp)
      throw new UnauthorizedException("No se pudo emitir refresh token.");
    return {
      accessToken,
      refreshToken,
      refreshExpiresAt: new Date(claims.exp * 1000),
    };
  }

  private async insertRefreshToken(
    manager: EntityManager,
    params: {
      sessionId: string;
      userId: string;
      familyId: string;
      token: string;
      expiresAt: Date;
      requestContext: RequestContext;
    },
  ) {
    await manager.query(
      `INSERT INTO public.report_auth_refresh_tokens
        (id, session_id, user_id, token_hash, jti, family_id, status, expires_at, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8, $9)`,
      [
        randomUUID(),
        params.sessionId,
        params.userId,
        this.hashToken(params.token),
        this.getJti(params.token),
        params.familyId,
        params.expiresAt,
        params.requestContext.ipAddress ?? null,
        params.requestContext.userAgent ?? null,
      ],
    );
  }

  private async recordLoginAttempt(
    dataSource: DataSource,
    username: string,
    userId: string | null,
    succeeded: boolean,
    failureReason: string | null,
    requestContext: RequestContext,
  ) {
    await dataSource.query(
      `INSERT INTO public.report_auth_login_attempts
        (username, user_id, succeeded, failure_reason, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        username.trim(),
        userId,
        succeeded,
        failureReason,
        requestContext.ipAddress ?? null,
        requestContext.userAgent ?? null,
      ],
    );
  }

  private async verifyRefreshToken(
    token?: string,
  ): Promise<AuthTokenPayload & { jti: string }> {
    if (!token) throw new UnauthorizedException("Refresh token invalido.");
    try {
      const payload = await this.jwtService.verifyAsync<
        AuthTokenPayload & { jti: string }
      >(token, {
        secret: this.config.auth.JWT_REFRESH_SECRET,
      });
      if (
        payload.tokenType !== "refresh" ||
        !payload.sid ||
        !payload.tenantId ||
        !payload.jti
      ) {
        throw new Error("Invalid refresh token claims");
      }
      return payload;
    } catch {
      throw new UnauthorizedException("Refresh token invalido.");
    }
  }

  private hashToken(token: string) {
    return createHash("sha256").update(token).digest("hex");
  }

  private getJti(token: string) {
    const payload = this.jwtService.decode(token) as { jti?: string } | null;
    if (!payload?.jti)
      throw new UnauthorizedException("Refresh token sin identificador.");
    return payload.jti;
  }
}
