import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';

export class OfflinePeriodDto {
  @ApiProperty({ description: 'When the phone lost internet (ISO time)' })
  @IsDateString()
  from!: string;

  @ApiProperty({ description: 'When internet came back (ISO time)' })
  @IsDateString()
  to!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  workSessionId?: string;

  @ApiPropertyOptional({ enum: ['OFFLINE_MODE', 'NO_INTERNET'] })
  @IsOptional()
  @IsIn(['OFFLINE_MODE', 'NO_INTERNET'])
  reason?: 'OFFLINE_MODE' | 'NO_INTERNET';
}

export class OfflinePeriodsDto {
  @ApiProperty({ type: [OfflinePeriodDto] })
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => OfflinePeriodDto)
  periods!: OfflinePeriodDto[];
}
