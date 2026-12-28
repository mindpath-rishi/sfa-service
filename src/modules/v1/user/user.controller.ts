/**
 * User Controller
 * ---------------
 * Purpose : Handle user authentication lifecycle
 * Used by : WEB / MOBILE / BACK-OFFICE CLIENTS
 *
 * Responsibilities:
 * - Login with device & agent binding
 * - Refresh access tokens
 * - Logout and terminate sessions
 *
 * Notes:
 * - Authentication is device-scoped
 * - Sessions are middleware-driven
 * - JWT tokens are issued via UserService
 */

import {
  Controller,
  Post,
  Patch,
  Put,
  Get,
  UseGuards,
  Body,
  Res,
  Req,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBody,
  ApiCookieAuth,
  ApiHeader,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { UserService } from './user.service';
import { LoginPolicyService } from './login-policy.service';
import { UpdateLoginPolicyDto } from './dto/login-policy.dto';
import { SuperAdminGuard } from 'src/core/guards/super-admin.guard';
import {
  ChangePasswordDto,
  LoginDto,
  SwitchRoleDto,
  UpdateOwnProfileDto,
  UpdatePushTokenDto,
} from './dto/login.dto';

import { ApiSuccessResponse } from 'src/core/swagger/api.response.swagger';
import {
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
  ApiInternalErrorResponse,
} from 'src/core/swagger/api-error.response.swagger';

import { FeatureFlag } from 'src/core/decorators/feature-flag.decorator';
import { Public } from 'src/core/decorators/public.decorator';
import {
  API_MODULE,
  API_MODULE_ENABLE_KEYS,
  V1,
} from 'src/shared/constants/api.constants';
import { Agent } from 'src/modules/v1/user/user.enum';

@ApiTags('User')
@FeatureFlag(API_MODULE_ENABLE_KEYS.USER)
@ApiUnprocessableEntityResponse()
@ApiInternalErrorResponse()
@ApiUnauthorizedResponse()
@Controller({
  path: API_MODULE.USER,
  version: V1,
})
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly loginPolicy: LoginPolicyService,
  ) {}

  /* ======================================================
   * LOGIN POLICY (Super Admin only)
   * ====================================================== */

  @Get('login-policy')
  @UseGuards(SuperAdminGuard)
  @ApiOperation({
    summary: 'Login policy: single device login, day locked to device',
  })
  getLoginPolicy() {
    return this.loginPolicy.getPolicy();
  }

  @Put('login-policy')
  @UseGuards(SuperAdminGuard)
  @ApiOperation({ summary: 'Update the login policy' })
  @ApiBody({ type: UpdateLoginPolicyDto })
  updateLoginPolicy(@Body() dto: UpdateLoginPolicyDto) {
    return this.loginPolicy.updatePolicy(dto);
  }

  private getAccessToken(req: Request) {
    const authHeader = req.headers.authorization;
    return typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : req.cookies?.access_token;
  }

  /* ======================================================
   * LOGIN
   * ------------------------------------------------------
   * Purpose :
   * - Authenticate user using loginId & password
   * - Bind session to device & agent context
   * - Issue access & refresh tokens
   *
   * Requirements:
   * - Active session (middleware)
   * - Valid agent header
   * - Matching device ID
   * ====================================================== */
  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Login using loginId & password' })
  @ApiBody({ type: LoginDto })
  @ApiSuccessResponse(
    {
      accessToken: 'jwt.token.here',
      refreshToken: 'uuid',
      sessionId: 'uuid',
      expiresIn: '15m',
    },
    'Login successful',
  )
  @ApiCookieAuth('access_token')
  @ApiHeader({
    name: 'x-agent',
    description: 'Login agent context',
    required: true,
    enum: Agent,
  })
  @ApiHeader({
    name: 'x-device-id',
    description: 'Unique device identifier',
    required: true,
  })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Session must already be established (middleware-driven)
    const sessionId = (req as any).sessionId;
    if (!sessionId) {
      throw new BadRequestException('Session ID missing');
    }

    // Agent defines authentication context (e.g. BACK_OFFICE / ECOMMERCE)
    const agent = req.headers['x-agent'] as Agent;
    // if (!agent || !Object.values(Agent).includes(agent)) {
    //   throw new BadRequestException('Invalid agent');
    // }

    // Device ID is mandatory for device-scoped authentication
    const deviceId =
      (req.headers['x-device-id'] as string) || dto.deviceInfo.deviceId;
    // if (!deviceId) {
    //   throw new BadRequestException('Device ID missing');
    // }

    // Prevent device spoofing
    // if (dto.deviceInfo.deviceId !== deviceId) {
    //   throw new BadRequestException('Device ID mismatch');
    // }

    // Delegate authentication logic to service layer
    const result = await this.userService.login(
      dto,
      agent,
      sessionId,
      deviceId,
      req.ip,
    );

    // Set secure HTTP-only cookies for web clients
    res.cookie('access_token', result.accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: result.expiresInMs,
    });

    res.cookie('refresh_token', result.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 1000 * 60 * 60 * 24 * 7,
    });

    return result;
  }

  /* ======================================================
   * REFRESH TOKEN
   * ------------------------------------------------------
   * Purpose :
   * - Issue a new access token for an active session
   * - Validate refresh token & device binding
   *
   * Notes:
   * - Does not create a new session
   * ====================================================== */
  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh access token' })
  @ApiHeader({
    name: 'x-device-id',
    description: 'Unique device identifier',
    required: true,
  })
  @ApiSuccessResponse(
    {
      accessToken: 'new.jwt.token',
      expiresIn: '15m',
    },
    'Token refreshed',
  )
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const sessionId = (req as any).sessionId;
    if (!sessionId) {
      throw new BadRequestException('Session ID missing');
    }

    const deviceId = req.headers['x-device-id'] as string;
    if (!deviceId) {
      throw new BadRequestException('Device ID missing');
    }

    const refreshToken =
      req.cookies?.refresh_token || (req.headers['x-refresh-token'] as string);

    if (!refreshToken) {
      throw new BadRequestException('Refresh token missing');
    }

    const result = await this.userService.refresh(
      sessionId,
      refreshToken,
      deviceId,
    );

    res.cookie('access_token', result.accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: result.expiresInMs,
    });

    return result;
  }

  /* ======================================================
   * LOGOUT
   * ------------------------------------------------------
   * Purpose :
   * - Terminate active session for a specific device
   * - Clear authentication cookies
   * ====================================================== */
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Logout user' })
  @ApiHeader({
    name: 'x-device-id',
    description: 'Unique device identifier',
    required: true,
  })
  @ApiSuccessResponse(null, 'Logout successful')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const deviceId = req.headers['x-device-id'] as string;
    if (!deviceId) {
      throw new BadRequestException('Device ID missing');
    }

    return this.userService.logout(req, res, deviceId);
  }

  @Post('switch-role')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Driver: work as SALESMAN, or back as DRIVER' })
  @ApiBody({ type: SwitchRoleDto })
  switchRole(@Req() req: Request, @Body() dto: SwitchRoleDto) {
    const user = (req as any).user;
    return this.userService.switchRole(user.userId, user.sessionId, dto.role);
  }

  @Patch('device/push-token')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update active device push token' })
  @ApiBody({ type: UpdatePushTokenDto })
  @ApiSuccessResponse({ updated: true }, 'Push token updated')
  async updatePushToken(@Body() dto: UpdatePushTokenDto) {
    return this.userService.updatePushToken(dto.deviceId, dto.fcmToken);
  }

  @Patch('password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change current user password' })
  @ApiBody({ type: ChangePasswordDto })
  @ApiSuccessResponse({ updated: true }, 'Password changed successfully')
  async changePassword(@Req() req: Request, @Body() dto: ChangePasswordDto) {
    const sessionId = (req as any).sessionId;
    const accessToken = this.getAccessToken(req);

    return this.userService.changePassword(
      sessionId,
      dto.currentPassword,
      dto.newPassword,
      accessToken,
    );
  }

  @Get('profile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get current user profile' })
  async getProfile(@Req() req: Request) {
    return this.userService.getCurrentProfile(this.getAccessToken(req));
  }

  @Patch('profile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update current user profile' })
  @ApiBody({ type: UpdateOwnProfileDto })
  async updateProfile(@Req() req: Request, @Body() dto: UpdateOwnProfileDto) {
    return this.userService.updateCurrentProfile(this.getAccessToken(req), dto);
  }
}
