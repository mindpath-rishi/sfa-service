import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { MAP_VEHICLE_ICONS } from '../tracking-settings.service';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const ACCURACY_MODES = ['HIGH', 'BALANCED', 'LOW'] as const;

/** Settings applied on the phone (also used for per-user overrides). */
export class DeviceTrackingSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  trackingEnabled?: boolean;

  @ApiPropertyOptional({ enum: ACCURACY_MODES })
  @IsOptional()
  @IsIn(ACCURACY_MODES)
  accuracyMode?: (typeof ACCURACY_MODES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(600)
  foregroundIntervalSec?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  foregroundDistanceM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  backgroundEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(900)
  backgroundIntervalSec?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  backgroundDistanceM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(2000)
  maxAccuracyM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(900)
  heartbeatSec?: number;

  @ApiPropertyOptional({
    description:
      'Require "Allow all the time" location: the app blocks Start Day and keeps asking until granted',
  })
  @IsOptional()
  @IsBoolean()
  requireAlwaysLocation?: boolean;

  @ApiPropertyOptional({
    description:
      'Android: require battery "Unrestricted" so the phone cannot stop the background service; blocks Start Day until set',
  })
  @IsOptional()
  @IsBoolean()
  requireBatteryUnrestricted?: boolean;
}

export class TrackingSettingsDto extends DeviceTrackingSettingsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  storageToleranceM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(900)
  storageKeepAliveSec?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  roadSnapEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  stopMinMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(500)
  stopRadiusM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  fluctuationFilterEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(300)
  fluctuationMaxSpeedKmh?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(5000)
  fluctuationImpossibleMinM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  fluctuationMovingSpeedKmh?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(200)
  fluctuationJitterRadiusM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(20)
  @Max(500)
  fluctuationCoarseAccuracyM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(1000)
  fluctuationSpikeMinM?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(900)
  fluctuationSuspectTimeoutSec?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  stopExcursionMaxPoints?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  stopExcursionMaxMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(60)
  stopMergeGapMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2000)
  fluctuationLegMinM?: number;

  @ApiPropertyOptional({ enum: MAP_VEHICLE_ICONS })
  @IsOptional()
  @IsIn(MAP_VEHICLE_ICONS)
  mapVehicleIcon?: (typeof MAP_VEHICLE_ICONS)[number];
}

export class TrackingOverrideDto {
  @ApiPropertyOptional()
  @IsString()
  @IsNotEmpty()
  employeeId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  employeeName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  @ApiPropertyOptional({ type: DeviceTrackingSettingsDto })
  @ValidateNested()
  @Type(() => DeviceTrackingSettingsDto)
  settings!: DeviceTrackingSettingsDto;
}

export class RestoreTrackingSettingsDto {
  @ApiPropertyOptional({ description: 'Why the version is restored' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class UpdateTrackingSettingsDto {
  @ApiPropertyOptional({
    description: 'Reason for the change (shown in version history)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  @ApiPropertyOptional({ type: TrackingSettingsDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => TrackingSettingsDto)
  settings?: TrackingSettingsDto;

  @ApiPropertyOptional({ type: [TrackingOverrideDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => TrackingOverrideDto)
  overrides?: TrackingOverrideDto[];
}
