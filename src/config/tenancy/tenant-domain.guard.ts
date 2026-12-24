import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Request } from "express";
import { TenantResolverService } from "./tenant-resolver.service";

@Injectable()
export class TenantDomainGuard implements CanActivate {
  constructor(private readonly tenantResolver: TenantResolverService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const tenantOrigin = [
      request.get("origin"),
      request.get("referer"),
      request.get("x-client-origin"),
      request.get("host"),
    ].find((value) => value?.trim());

    if (!tenantOrigin) {
      throw new UnauthorizedException("No se pudo identificar el tenant.");
    }

    await this.tenantResolver.resolveForLogin(tenantOrigin);
    return true;
  }
}
