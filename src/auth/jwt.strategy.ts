import { Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigType } from "@nestjs/config";
import { PassportStrategy } from "@nestjs/passport";
import { Request } from "express";
import { ExtractJwt, Strategy } from "passport-jwt";
import { appConfig } from "../config/app.config";
import { TenantResolverService } from "../config/tenancy/tenant-resolver.service";
import { TenantDataSourceFactory } from "../config/tenancy/tenant-ds.factory";
import { TenancyContextService } from "../config/tenancy/tenancy.context";

type AccessTokenPayload = {
  sub: string;
  username: string;
  tenantId: string;
  sid: string;
  tokenType: string;
  modules?: Array<{ id: number; code: string; name: string; route: string }>;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    @Inject(appConfig.KEY)
    config: ConfigType<typeof appConfig>,
    private readonly tenantResolver: TenantResolverService,
    private readonly tenantDataSourceFactory: TenantDataSourceFactory,
    private readonly tenancyContext: TenancyContextService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        (request: Request) => request?.cookies?.["access_token"] ?? null,
        ExtractJwt.fromAuthHeaderAsBearerToken(),
      ]),
      ignoreExpiration: false,
      secretOrKey: config.auth.JWT_SECRET,
    });
  }

  async validate(payload: AccessTokenPayload) {
    if (payload.tokenType !== "access" || !payload.tenantId || !payload.sid) {
      throw new UnauthorizedException("La sesion no es valida.");
    }
    const requestTenantId = this.tenancyContext.getTenantId();
    if (requestTenantId && requestTenantId !== payload.tenantId) {
      throw new UnauthorizedException(
        "El tenant del token no coincide con la URL.",
      );
    }
    const tenant = requestTenantId
      ? { id: requestTenantId, dbName: this.tenancyContext.getDbName()! }
      : await this.tenantResolver.resolveById(payload.tenantId);
    const dataSource = await this.tenantDataSourceFactory.get();
    const sessions = await dataSource.query(
      `SELECT session.id, session.last_activity_at
       FROM public.auth_sessions AS session
       JOIN public.user_auth ON user_auth.id_user = session.user_id
         AND user_auth.is_active = true
       WHERE session.id = $1 AND session.user_id = $2
         AND session.metadata_json->>'tenantId' = $3
         AND session.module_id = 2 AND session.status_id = 40001
         AND session.expires_at > now()
       LIMIT 1`,
      [payload.sid, payload.sub, payload.tenantId],
    );
    if (!sessions.length)
      throw new UnauthorizedException("La sesion vencio o fue revocada.");
    if (
      !sessions[0].last_activity_at ||
      Date.now() - new Date(sessions[0].last_activity_at).getTime() > 60_000
    ) {
      await dataSource.query(
        `UPDATE public.auth_sessions
         SET last_activity_at = now(), last_seen_at = now()
         WHERE id = $1`,
        [payload.sid],
      );
    }
    return {
      userId: payload.sub,
      username: payload.username,
      sessionId: payload.sid,
      tenantId: payload.tenantId,
      tenantDbName: tenant.dbName,
      modules: payload.modules || [],
    };
  }
}
