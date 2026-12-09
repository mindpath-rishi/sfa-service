import {
  IsOptional,
  IsNumber,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class PaginationDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({ example: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(10000) // clients request up to 10000 for dropdowns
  limit?: number = 10;

  @ApiPropertyOptional({
    description:
      'Fast deep paging: send meta.nextCursor of the previous page (page is then ignored)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  cursor?: string;
}
