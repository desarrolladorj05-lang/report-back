import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Request,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { Request as ExpressRequest, Response } from "express";
import { AuthService } from "./auth.service";
import { LoginDto } from "./dto/login.dto";
import { RegisterDto } from "./dto/register.dto";
import { JwtAuthGuard } from "./jwt.auth.guard";
import { AuthzService } from "./authz.service";

@Controller("auth")
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly authzService: AuthzService,
  ) {}

  @Throttle({
    default: {
      limit: 10,
      ttl: 300000,
      getTracker: (request) => {
        const clientIp =
          request.headers?.["cf-connecting-ip"] || request.ip || "unknown";
        const username = String(request.body?.username || "anonymous")
          .trim()
          .toLowerCase();
        return `${clientIp}:${username}`;
      },
    },
  })
  @Post("login")
  async login(
    @Body() loginDto: LoginDto,
    @Req() request: ExpressRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const user = await this.authService.validateUser(
      loginDto.username,
      loginDto.password,
      this.getClientOrigin(request),
    );
    if (!user) throw new UnauthorizedException("Credenciales invalidas.");

    const accessToken = this.authService.generateAccessToken(user);
    const refreshToken = this.authService.generateRefreshToken(user);
    response.cookie("refresh_token", refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/api/auth",
    });
    return {
      message: "Login exitoso",
      accessToken,
      user: {
        username: user.username,
        alias: user.alias,
        tenantId: user.tenantId,
        modules: user.modules,
      },
    };
  }

  @Post("refresh")
  async refresh(
    @Req() request: ExpressRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const session = await this.authService.refreshSession(
      request.cookies?.["refresh_token"],
    );
    response.cookie("refresh_token", session.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: "/api/auth",
    });
    return { accessToken: session.accessToken };
  }

  @Throttle({ default: { limit: 5, ttl: 3600000 } })
  @Post("register")
  register(@Body() registerDto: RegisterDto, @Req() request: ExpressRequest) {
    return this.authService.register(
      registerDto.username,
      registerDto.password,
      this.getClientOrigin(request),
    );
  }

  @Post("logout")
  logout(@Res({ passthrough: true }) response: Response) {
    response.clearCookie("access_token", { path: "/" });
    response.clearCookie("refresh_token", { path: "/api/auth" });
    return { message: "Sesion cerrada" };
  }

  @UseGuards(JwtAuthGuard)
  @Get("profile")
  async getProfile(@Request() request) {
    const companyName = await this.authService.getCompanyName();
    return { ...request.user, companyName };
  }

  @UseGuards(JwtAuthGuard)
  @Get("bootstrap")
  bootstrap(@Request() request) {
    return this.authzService.getBootstrap(request.user.userId);
  }

  private getClientOrigin(request: ExpressRequest): string | undefined {
    return (
      request.get("origin") ??
      request.get("referer") ??
      request.get("x-client-origin") ??
      undefined
    );
  }
}
