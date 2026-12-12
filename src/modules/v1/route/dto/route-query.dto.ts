import { RouteStatus } from 'src/shared/enums/route.enums';

import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

import { PaginationDto } from 'src/shared/dto/pagination.dto';

export const ROUTE_CUSTOMER_TABS = [
  'visited',
  'not_visited',
  'no_order',
  'no_order_30d',
] as const;
export type RouteCustomerTab = (typeof ROUTE_CUSTOMER_TABS)[number];

/**
 * RouteQueryDto
 */
export class RouteQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Search by name, code, or identifier',
    example: 'search term',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  searchText?: string;

  @ApiPropertyOptional({
    type: String,
    description: 'Business identifier for route',
    example: 'ROUTE-001',
  })
  @IsOptional()
  @IsString()
  routeId?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'Main Route',
  })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ type: String, description: 'Filter by country ID' })
  @IsOptional()
  @IsString()
  countryId?: string;

  @ApiPropertyOptional({ type: String, description: 'Filter by province ID' })
  @IsOptional()
  @IsString()
  provinceId?: string;

  @ApiPropertyOptional({ type: String, description: 'Filter by market ID' })
  @IsOptional()
  @IsString()
  marketId?: string;

  @ApiPropertyOptional({
    type: String,
    description: 'Filter by customer category ID',
  })
  @IsOptional()
  @IsString()
  customerCategoryId?: string;

  @ApiPropertyOptional({
    enum: RouteStatus,
    description: 'Filter by status',
    default: RouteStatus.ACTIVE,
  })
  @IsOptional()
  @IsEnum(RouteStatus)
  status?: RouteStatus;

  @ApiPropertyOptional({ example: 'name' })
  @IsOptional()
  @IsString()
  sortBy?: string;

  @ApiPropertyOptional({ example: 'asc' })
  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}

/**
 * RouteCustomerQueryDto
 */
export class RouteCustomerQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Search by outlet name, phone, owner',
    example: 'ABC Store',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  searchText?: string;

  @ApiPropertyOptional({
    description: 'Route session id',
    example: 'ROUID98989898',
  })
  @IsOptional()
  @IsString()
  routeSessionId?: string;

  @ApiPropertyOptional({
    description: 'Filter by customer status',
    example: 'ACTIVE',
  })
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Filter by customer IDs',
    example: ['561943761', '561943762'],
  })
  @IsOptional()
  customerIds?: string[];

  @ApiPropertyOptional({
    description: "Today's visit tab, applied on the server before paging",
    enum: ROUTE_CUSTOMER_TABS,
    example: 'not_visited',
  })
  @IsOptional()
  @IsIn(ROUTE_CUSTOMER_TABS)
  tab?: RouteCustomerTab;

  @ApiPropertyOptional({
    description: 'Comma-separated customer statuses (any of)',
    example: 'ACTIVE,VERIFICATION_PENDING',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z_]+(,[A-Z_]+)*$/)
  statuses?: string;

  @ApiPropertyOptional({
    description: "Comma-separated today's visit statuses (any of): COMPLETED, NOT_VISITED",
    example: 'NOT_VISITED',
  })
  @IsOptional()
  @IsString()
  @Matches(/^(COMPLETED|NOT_VISITED)(,(COMPLETED|NOT_VISITED))*$/)
  visitStatuses?: string;
}
