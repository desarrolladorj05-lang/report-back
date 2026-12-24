import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { ConfigType } from "@nestjs/config";
import * as bcrypt from "bcryptjs";
import { DataSource, EntityManager, ILike } from "typeorm";
import { TenantDataSourceFactory } from "src/config/tenancy/tenant-ds.factory";
import { ResolvedTenant } from "src/config/tenancy/tenant-resolver.service";
import { TenancyContextService } from "src/config/tenancy/tenancy.context";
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
    private readonly tenantDataSourceFactory: TenantDataSourceFactory,
    private readonly tenancyContext: TenancyContextService,
    private readonly jwtService: JwtService,
    @Inject(appConfig.KEY)
    private readonly config: ConfigType<typeof appConfig>,
  ) {}

  async validateUser(username: string, password: string): Promise<any> {
    const tenant = this.getCurrentTenant();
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
    requestContext: RequestContext = {},
  ) {
    const user = await this.validateUser(username, password);
    const dataSource = await this.tenantDataSourceFactory.get();
    if (!user) {
      await this.recordSecurityProcessLog(dataSource.manager, {
        userId: null,
        username: username.trim(),
        eventTypeId: 2230002,
        resultTypeId: 2260002,
        severityId: 2250002,
        requestContext,
      });
      throw new UnauthorizedException("Credenciales invalidas.");
    }

    const sessionId = randomUUID();
    const familyId = randomUUID();
    const tokenPair = await this.issueTokenPair(user, sessionId);
    await dataSource.transaction(async (manager) => {
      await manager.query(
        `INSERT INTO public.auth_sessions
          (id, user_id, status_id, module_id, started_at, last_seen_at,
           last_activity_at, expires_at, ip_address, user_agent, metadata_json,
           created_by, updated_by)
         VALUES ($1, $2, 40001, 2, now(), now(), now(), $3, $4, $5, $6::jsonb, $2, $2)`,
        [
          sessionId,
          user.id_user,
          tokenPair.refreshExpiresAt,
          requestContext.ipAddress ?? null,
          requestContext.userAgent ?? null,
          JSON.stringify({ tenantId: user.tenantId, application: "GERENCIAL" }),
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
      await this.recordSecurityProcessLog(manager, {
        userId: user.id_user,
        username: username.trim(),
        eventTypeId: 2230001,
        resultTypeId: 2260001,
        severityId: 2250001,
        requestContext,
      });
    });

    return { ...tokenPair, user };
  }

  async refresh(
    refreshToken: string | undefined,
    requestContext: RequestContext = {},
  ) {
    const payload = await this.verifyRefreshToken(refreshToken);
    const tenant = this.getCurrentTenant();
    if (payload.tenantId !== tenant.id) {
      throw new UnauthorizedException(
        "Refresh token no corresponde al tenant.",
      );
    }
    const dataSource = await this.tenantDataSourceFactory.get();
    const user = await this.findAuthorizedUserById(
      dataSource,
      payload.sub,
      tenant,
    );
    const currentHash = this.hashToken(refreshToken!);
    const outcome = await dataSource.transaction(async (manager) => {
      const rows = await manager.query(
        `SELECT rt.id, rt.session_id, rt.user_id, rt.token_family_id,
                rt.status_id AS token_status, rt.expires_at AS token_expires_at,
                sess.status_id AS session_status, sess.expires_at AS session_expires_at
         FROM public.auth_refresh_tokens AS rt
         JOIN public.auth_sessions AS sess ON sess.id = rt.session_id
         WHERE rt.token_hash = $1 AND rt.jti = $2 AND rt.session_id = $3
         FOR UPDATE OF rt, sess`,
        [currentHash, payload.jti, payload.sid],
      );
      const current = rows[0];
      if (!current) return { kind: "invalid" as const };

      if (Number(current.token_status) !== 40001) {
        if (Number(current.token_status) === 40040) {
          await manager.query(
            `UPDATE public.auth_sessions
             SET status_id = 40039, ended_at = now(), revoked_at = now(),
                 revoked_reason = 'REFRESH_TOKEN_REUSE'
             WHERE id = $1 AND status_id = 40001`,
            [current.session_id],
          );
          await manager.query(
            `UPDATE public.auth_refresh_tokens
             SET status_id = 40039, revoked_at = now(), revoked_reason = 'REFRESH_TOKEN_REUSE'
             WHERE session_id = $1 AND status_id = 40001`,
            [current.session_id],
          );
          return { kind: "reuse" as const };
        }
        return { kind: "invalid" as const };
      }
      if (
        Number(current.session_status) !== 40001 ||
        new Date(current.token_expires_at).getTime() <= Date.now() ||
        new Date(current.session_expires_at).getTime() <= Date.now()
      ) {
        return { kind: "invalid" as const };
      }

      const next = await this.issueTokenPair(user, payload.sid);
      const nextTokenId = randomUUID();
      const nextJti = this.getJti(next.refreshToken);
      await manager.query(
        `INSERT INTO public.auth_refresh_tokens
          (id, session_id, user_id, token_hash, jti, token_family_id,
           parent_token_id, status_id, expires_at, ip_address, user_agent,
           created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 40001, $8, $9, $10, $3, $3)`,
        [
          nextTokenId,
          payload.sid,
          user.id_user,
          this.hashToken(next.refreshToken),
          nextJti,
          current.token_family_id,
          current.id,
          next.refreshExpiresAt,
          requestContext.ipAddress ?? null,
          requestContext.userAgent ?? null,
        ],
      );
      await manager.query(
        `UPDATE public.auth_refresh_tokens
         SET status_id = 40040, used_at = now(), last_used_at = now(), replaced_by_token_id = $2
         WHERE id = $1 AND status_id = 40001`,
        [current.id, nextTokenId],
      );
      await manager.query(
        `UPDATE public.auth_sessions
         SET expires_at = $2, last_activity_at = now(), last_seen_at = now(),
             ip_address = $3, user_agent = $4
         WHERE id = $1 AND status_id = 40001`,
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
    const tenant = this.getCurrentTenant();
    if (payload.tenantId !== tenant.id) return;
    const dataSource = await this.tenantDataSourceFactory.get();
    await dataSource.transaction(async (manager) => {
      await manager.query(
        `UPDATE public.auth_sessions
         SET status_id = 40039, ended_at = now(), revoked_at = now(), revoked_reason = 'USER_LOGOUT'
         WHERE id = $1 AND user_id = $2 AND status_id = 40001`,
        [payload.sid, payload.sub],
      );
      await manager.query(
        `UPDATE public.auth_refresh_tokens
         SET status_id = 40039, revoked_at = now(), revoked_reason = 'USER_LOGOUT'
         WHERE session_id = $1 AND status_id = 40001`,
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

  private getCurrentTenant(): ResolvedTenant {
    const id = this.tenancyContext.getTenantId();
    const dbName = this.tenancyContext.getDbName();
    if (!id || !dbName) {
      throw new UnauthorizedException(
        "No se resolvio el tenant de la solicitud.",
      );
    }
    return { id, dbName };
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
      `INSERT INTO public.auth_refresh_tokens
        (id, session_id, user_id, token_hash, jti, token_family_id, status_id,
         expires_at, ip_address, user_agent, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 40001, $7, $8, $9, $3, $3)`,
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

  private async recordSecurityProcessLog(
    manager: EntityManager,
    params: {
      userId: string | null;
      username: string;
      eventTypeId: number;
      resultTypeId: number;
      severityId: number;
      requestContext: RequestContext;
    },
  ) {
    await manager.query(
      `INSERT INTO public.security_process_logs
        (user_id, target_user_id, module_id, event_type_id, process_type_id,
         result_type_id, severity_id, ip_address, user_agent, endpoint,
         http_method, description, metadata_json, created_by, updated_by)
       VALUES ($1, $1, 2, $2, 2240001, $3, $4, $5, $6,
         '/api/auth/login', 'POST', $7, $8::jsonb, $1, $1)`,
      [
        params.userId,
        params.eventTypeId,
        params.resultTypeId,
        params.severityId,
        params.requestContext.ipAddress ?? null,
        params.requestContext.userAgent ?? null,
        params.eventTypeId === 2230001
          ? `Inicio de sesión de Gerencial para ${params.username}.`
          : `Intento de inicio de sesión de Gerencial rechazado para ${params.username}.`,
        JSON.stringify({ username: params.username, application: "GERENCIAL" }),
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
