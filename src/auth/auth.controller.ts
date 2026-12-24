import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Request,
  Res,
  UseGuards,
} from "@nestjs/common";
import { Request as ExpressRequest, Response } from "express";
import { AuthService } from "./auth.service";
import { LoginDto } from "./dto/login.dto";
import { JwtAuthGuard } from "./jwt.auth.guard";
import { AuthzService } from "./authz.service";

const ACCESS_COOKIE = "access_token";
const REFRESH_COOKIE = "refresh_token";
const REFRESH_COOKIE_PATH = "/api/auth";

@Controller("auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authzService: AuthzService,
  ) {}

  @Post("login")
  async login(
    @Body() loginDto: LoginDto,
    @Req() request: ExpressRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.login(
      loginDto.username,
      loginDto.password,
      this.getClientOrigin(request),
      this.getRequestContext(request),
    );
    this.setSessionCookies(response, result);
    return {
      message: "Login exitoso",
      user: {
        username: result.user.username,
        alias: result.user.alias,
        tenantId: result.user.tenantId,
        modules: result.user.modules,
      },
    };
  }

  @Post("refresh")
  async refresh(
    @Req() request: ExpressRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.authService.refresh(
      request.cookies?.[REFRESH_COOKIE],
      this.getRequestContext(request),
    );
    this.setSessionCookies(response, result);
    return { message: "Sesion renovada" };
  }

  @Post("logout")
  async logout(
    @Req() request: ExpressRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    await this.authService.logout(request.cookies?.[REFRESH_COOKIE]);
    response.clearCookie(ACCESS_COOKIE, { path: "/" });
    response.clearCookie(REFRESH_COOKIE, { path: REFRESH_COOKIE_PATH });
    return { message: "Sesion cerrada" };
  }

  @UseGuards(JwtAuthGuard)
  @Get("profile")
  getProfile(@Request() request) {
    return request.user;
  }

  @UseGuards(JwtAuthGuard)
  @Get("bootstrap")
  bootstrap(@Request() request) {
    return this.authzService.getBootstrap(request.user.userId);
  }

  private setSessionCookies(
    response: Response,
    result: { accessToken: string; refreshToken: string; refreshExpiresAt: Date },
  ) {
    const secure = process.env.NODE_ENV === "production";
    response.cookie(ACCESS_COOKIE, result.accessToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      maxAge: 60 * 60 * 1000,
      path: "/",
    });
    response.cookie(REFRESH_COOKIE, result.refreshToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      maxAge: Math.max(0, result.refreshExpiresAt.getTime() - Date.now()),
      path: REFRESH_COOKIE_PATH,
    });
  }

  private getClientOrigin(request: ExpressRequest): string | undefined {
    return (
      request.get("origin") ??
      request.get("referer") ??
      request.get("x-client-origin") ??
      undefined
    );
  }

  private getRequestContext(request: ExpressRequest) {
    return {
      ipAddress: request.ip,
      userAgent: request.get("user-agent") ?? undefined,
    };
  }
}
