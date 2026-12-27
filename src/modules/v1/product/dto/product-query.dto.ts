/**
 * Product Query DTO
 * -----------------
 * Purpose : Filter and paginate product records
 * Used by : PRODUCT LISTING / ADMIN SCREENS
 *
 * Supports:
 * - Name/code/SKU search
 * - Multiple category filtering
 * - Multiple brand filtering
 * - Status filtering
 * - Pagination
 */

import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsEnum, IsIn } from 'class-validator';
import { ProductStatus } from 'src/shared/enums/product.enums';
import { PaginationDto } from 'src/shared/dto/pagination.dto';
import {
  PRICE_EXPORT_LAYOUTS,
  type PriceExportLayout,
} from '../product-price-export';

export class ProductQueryDto extends PaginationDto {
  /**
   * Search Text
   * -----------
   * Purpose : Search by product name, code, or SKU
   */
  @ApiPropertyOptional({
    description: 'Search by product name, code, or SKU',
    example: 'iphone',
  })
  @IsOptional()
  @IsString()
  searchText?: string;

  @ApiPropertyOptional({ example: 'RETAIL' })
  @IsOptional()
  @IsString()
  customerCategoryId?: string;

  @ApiPropertyOptional({
    description: 'Include schemes applicable to each returned product',
    example: 'true',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  includeSchemes?: string;

  @ApiPropertyOptional({ description: 'Route used for scheme applicability' })
  @IsOptional()
  @IsString()
  routeId?: string;

  @ApiPropertyOptional({
    description: 'Province used for scheme applicability',
  })
  @IsOptional()
  @IsString()
  provinceId?: string;

  @ApiPropertyOptional({ description: 'Van used for scheme applicability' })
  @IsOptional()
  @IsString()
  vanId?: string;

  @ApiPropertyOptional({
    description:
      'Keep products that do not have a price for the requested customer category',
    example: 'true',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  includeUnpricedProducts?: string;

  /**
   * Category IDs
   * -------------
   * Purpose : Filter by multiple product categories
   * Format : Comma-separated string (e.g., "cat1,cat2,cat3")
   */
  @ApiPropertyOptional({
    description: 'Filter by multiple category IDs (comma-separated)',
    example: '507f1f77bcf86cd799439011,507f1f77bcf86cd799439012',
  })
  @IsOptional()
  @IsString()
  categoryIds?: string;

  @ApiPropertyOptional({ description: 'Filter by exact category ID' })
  @IsOptional()
  @IsString()
  categoryId?: string;

  @ApiPropertyOptional({ description: 'Filter by exact parent category ID' })
  @IsOptional()
  @IsString()
  parentCategoryId?: string;

  @ApiPropertyOptional({ description: 'Sort by exact sortBy' })
  @IsOptional()
  @IsString()
  sortBy?: string;

  @ApiPropertyOptional({ description: 'Sort by exact sortOrder' })
  @IsOptional()
  @IsString()
  sortOrder?: string;

  /**
   * Brands
   * ------
   * Purpose : Filter by multiple brand names
   * Format : Comma-separated string (e.g., "Apple,Samsung,Google")
   */
  @ApiPropertyOptional({
    description: 'Filter by multiple brand names (comma-separated)',
    example: 'Apple,Samsung,Google',
  })
  @IsOptional()
  @IsString()
  brands?: string;

  /**
   * Status
   * ------
   * Purpose : Filter active or inactive products
   */
  @ApiPropertyOptional({
    description: 'Filter by product status',
    example: ProductStatus.ACTIVE,
    enum: ProductStatus,
  })
  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;

  /**
   * Min Price
   * ---------
   * Purpose : Filter products with minimum price
   */
  @ApiPropertyOptional({
    description: 'Minimum price filter',
    example: '100',
  })
  @IsOptional()
  @IsString()
  minPrice?: string;

  /**
   * Max Price
   * ---------
   * Purpose : Filter products with maximum price
   */
  @ApiPropertyOptional({
    description: 'Maximum price filter',
    example: '1000',
  })
  @IsOptional()
  @IsString()
  maxPrice?: string;

  /**
   * In Stock Only
   * -------------
   * Purpose : Show only products with stock > 0
   */
  @ApiPropertyOptional({
    description: 'Show only products in stock',
    example: 'true',
  })
  @IsOptional()
  @IsString()
  inStockOnly?: string;

  @ApiPropertyOptional({
    description: 'Show only products in stock',
    example: 'true',
  })
  @IsOptional()
  @IsString()
  isFocusedPack?: string;

  /**
   * Has Discount
   * ------------
   * Purpose : Show only products with active discount
   */
  @ApiPropertyOptional({
    description: 'Show only products with active discount',
    example: 'true',
  })
  @IsOptional()
  @IsString()
  hasDiscount?: string;

  @ApiPropertyOptional({ enum: ['excel', 'pdf'] })
  @IsOptional()
  @IsIn(['excel', 'pdf'])
  fileType?: 'excel' | 'pdf';

  @ApiPropertyOptional({ description: 'Comma-separated export column keys' })
  @IsOptional()
  @IsString()
  columns?: string;
}

/** Same filters as the product list, plus how the prices are laid out */
export class ProductPriceExportQueryDto extends ProductQueryDto {
  @ApiPropertyOptional({
    enum: PRICE_EXPORT_LAYOUTS,
    default: 'province',
    description:
      'province: one column per price region; product: one row per product and region',
  })
  @IsOptional()
  @IsIn(PRICE_EXPORT_LAYOUTS)
  layout?: PriceExportLayout;
}
