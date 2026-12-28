import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';

import { JwtPayload } from '../../../shared/interfaces/jwt-payload.interface';
import { jwtConfig } from '../../../core/config/jwt.config';
import { jwtExtractor } from '../../../core/auth/jwt-extractor';
import { RequestContextStore } from 'src/core/context/request-context';
import { LoginPolicyService } from './login-policy.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private readonly loginPolicy: LoginPolicyService,
  ) {
    const secret = config.get<string>('JWT_SECRET');
    if (!secret) {
      throw new Error('JWT_SECRET missing');
    }

    super({
      jwtFromRequest: jwtExtractor,
      secretOrKey: secret,
      issuer: jwtConfig.issuer,
      audience: jwtConfig.audience,
    });
  }

  async validate(payload: JwtPayload) {
    if (!payload?.sub || !payload?.sid) {
      throw new UnauthorizedException('Invalid JWT payload');
    }

    // Single device login: a newer sign-in on another device ends this session
    if (
      payload.dt &&
      this.loginPolicy.appliesTo(payload.dt) &&
      !(await this.loginPolicy.isCurrentSession(payload.sub, payload.sid))
    ) {
      throw new UnauthorizedException(
        'You were signed out because your account was signed in on another device.',
      );
    }

    /**
     * ✅ SET CONTEXT HERE (MOST IMPORTANT PART)
     */
    const store = RequestContextStore.getStore();

    if (store) {
      store.userId = payload.sub;
      store.role = payload.role;
      store.roleId = payload.roleId;
      store.baseRole = payload.baseRole;
      store.name = payload.name;
      store.vanId = payload.vanId; // ✅ FIX: SET VAN ID
      store.deviceId = payload.deviceId;
      store.offlineAccessAllowed = payload.offlineAccessAllowed === true;
    }

    /**
     * ✅ Attach to request.user
     */
    return {
      userId: payload.sub,
      role: payload.role,
      roleId: payload.roleId,
      baseRole: payload.baseRole,
      sessionId: payload.sid,
      deviceId: payload.deviceId,
      name: payload.name,
      vanId: payload.vanId, // optional but useful
      offlineAccessAllowed: payload.offlineAccessAllowed === true,
    };
  }
}
