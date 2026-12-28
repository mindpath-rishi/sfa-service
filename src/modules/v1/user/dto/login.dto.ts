/**
 * Login DTOs
 * ----------
 * Purpose : Define and validate login request payload
 * Used by : AUTHENTICATION / LOGIN FLOWS
 *
 * Supports:
 * - User authentication via loginId and password
 * - Device-level session binding
 * - Security auditing and push notification setup
 *
 * Notes:
 * - Device information is mandatory for login
 * - Passwords are transmitted in plain text and hashed internally
 */

import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  MinLength,
  MaxLength,
  IsObject,
  ValidateNested,
  IsOptional,
  IsIn,
  ValidateIf,
  IsEmail,
  IsNumber,
  IsBoolean,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Device Info DTO
 * ---------------
 * Purpose : Capture client device metadata at login time
 * Used by : SESSION MANAGEMENT / SECURITY / PUSH NOTIFICATIONS
 *
 * Notes:
 * - Device ID should be stable across sessions
 * - Push token is applicable for mobile clients only
 */
export class DeviceInfoDto {
  /**
   * Device ID
   * ---------
   * Purpose : Stable unique identifier for the client device
   */
  @ApiProperty({
    example: 'b9f7a2c2-1c9b-4e91',
    description: 'Unique device identifier (UUID or stable ID)',
    default: 'b9f7a2c2-1c9b-4e91',
  })
  @IsString({ message: 'Device ID must be a string' })
  @IsNotEmpty({ message: 'Device ID is required' })
  deviceId!: string;

  /**
   * Device Type
   * -----------
   * Purpose : Identify client platform
   *
   * Allowed values:
   * - web
   * - android
   * - ios
   */
  @ApiProperty({
    example: 'web',
    description: 'Device type',
    enum: ['web', 'android', 'ios'],
  })
  @IsString()
  @IsIn(['web', 'android', 'ios'], {
    message: 'Device type must be web, android, or ios',
  })
  deviceType!: 'web' | 'android' | 'ios';

  /**
   * Operating System
   * ----------------
   * Purpose : Identify client OS
   */
  @ApiProperty({
    example: 'Linux',
    description: 'Operating system',
    required: false,
  })
  @IsOptional()
  @IsString()
  os?: string;

  /**
   * Operating System Version
   * ------------------------
   * Purpose : Capture OS version details
   */
  @ApiProperty({
    example: 'Ubuntu 22.04',
    description: 'Operating system version',
    required: false,
  })
  @IsOptional()
  @IsString()
  osVersion?: string;

  /**
   * Browser Info
   * ------------
   * Purpose : Capture browser name and version (web clients only)
   */
  @ApiProperty({
    example: 'Chrome 120',
    description: 'Browser name/version (web only)',
    required: false,
  })
  @IsOptional()
  @IsString()
  browser?: string;

  /**
   * Application Version
   * -------------------
   * Purpose : Identify client application build/version
   */
  @ApiProperty({
    example: '1.3.0',
    description: 'Application version',
    required: false,
  })
  @IsOptional()
  @IsString()
  appVersion?: string;

  /**
   * Push Notification Token
   * -----------------------
   * Purpose : Enable push notifications for mobile clients
   *
   * Notes:
   * - Applicable for Android and iOS devices
   */
  @IsOptional()
  @IsString()
  fcmToken?: string;

  /* ---------- Hardware / build details (optional, for support & audit) ---------- */

  @IsOptional()
  @IsString()
  @MaxLength(100)
  brand?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  manufacturer?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  modelName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  modelId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  deviceName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  osBuildId?: string;

  @IsOptional()
  @IsNumber()
  totalMemoryMb?: number;

  /** false = emulator / simulator */
  @IsOptional()
  @IsBoolean()
  isPhysicalDevice?: boolean;

  @IsOptional()
  @IsBoolean()
  isRooted?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  appBuildVersion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  applicationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  locale?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  timezone?: string;

  @IsOptional()
  @IsNumber()
  screenWidth?: number;

  @IsOptional()
  @IsNumber()
  screenHeight?: number;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  networkType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  userAgent?: string;
}

/**
 * Login Request DTO
 * -----------------
 * Purpose : Authenticate user and bind session to a device
 * Used by : LOGIN / AUTHENTICATION APIs
 *
 * Flow:
 * - Validate credentials
 * - Validate device information
 * - Create authenticated session
 */
export class LoginDto {
  /**
   * Login ID
   * --------
   * Purpose : Unique user identifier
   *
   * Examples:
   * - Username
   * - Employee code
   * - Customer code
   */
  @ApiProperty({
    example: '9999999999',
    description: 'Login ID / Username / Employee or Customer Code',
  })
  @IsString({ message: 'Login ID must be a string' })
  @IsNotEmpty({ message: 'Login ID is required' })
  @MinLength(3, { message: 'Login ID must be at least 3 characters' })
  @MaxLength(50, { message: 'Login ID must not exceed 50 characters' })
  loginId!: string;

  /**
   * Password
   * --------
   * Purpose : User authentication secret
   *
   * Notes:
   * - Plain text in request
   * - Securely hashed internally
   */
  @ApiProperty({
    example: '123456789',
    description: 'User password',
  })
  @IsString({ message: 'Password must be a string' })
  @IsNotEmpty({ message: 'Password is required' })
  @MinLength(6, { message: 'Password must be at least 6 characters' })
  password!: string;

  /**
   * Device Information
   * ------------------
   * Purpose : Bind login session to a specific device
   *
   * Notes:
   * - Mandatory for all login requests
   */
  @ApiProperty({
    description: 'Device information',
    type: DeviceInfoDto,
  })
  @IsObject({ message: 'Device info must be an object' })
  @ValidateNested()
  @Type(() => DeviceInfoDto)
  deviceInfo!: DeviceInfoDto;
}

export class UpdatePushTokenDto {
  @ApiProperty({
    example: 'b9f7a2c2-1c9b-4e91',
    description: 'Unique device identifier',
  })
  @IsString()
  @IsNotEmpty()
  deviceId!: string;

  @ApiProperty({
    example: 'fcm-registration-token',
    description: 'Firebase Cloud Messaging registration token',
    required: false,
    nullable: true,
  })
  @ValidateIf((_, value) => value !== null)
  @IsOptional()
  @IsString()
  fcmToken?: string | null;
}

export class ChangePasswordDto {
  @ApiProperty({
    example: 'old-password',
    description: 'Current password',
  })
  @IsString()
  @IsNotEmpty()
  currentPassword!: string;

  @ApiProperty({
    example: 'new-password',
    description: 'New password',
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(6, { message: 'New password must be at least 6 characters' })
  newPassword!: string;
}

export class UpdateOwnProfileDto {
  @ApiProperty({ example: 'John Doe' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @ApiProperty({ example: 'john@example.com', required: false })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiProperty({ example: '9876543210', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  mobile?: string;
}

export class SwitchRoleDto {
  @ApiProperty({ enum: ['DRIVER', 'SALESMAN'] })
  @IsIn(['DRIVER', 'SALESMAN'], { message: 'role must be DRIVER or SALESMAN' })
  role!: 'DRIVER' | 'SALESMAN';
}
