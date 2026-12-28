import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class EmployeeLoginDto {
  @ApiProperty({
    description: 'Give (true) or take away (false) the app login',
  })
  @IsBoolean()
  enabled!: boolean;

  @ApiPropertyOptional({ description: 'Generated from the name when omitted' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  loginId?: string;

  @ApiPropertyOptional({ description: 'Required when enabling' })
  @ValidateIf((value: EmployeeLoginDto) => value.enabled === true)
  @IsString()
  @IsNotEmpty({ message: 'Password is required' })
  @MinLength(8, { message: 'Password must be at least 8 characters long' })
  @Matches(/^(?:Sfa@2026|(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&]).+)$/, {
    message:
      'Password must be Sfa@2026 or include uppercase, lowercase, number, and special character',
  })
  password?: string;
}
