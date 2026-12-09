/**
 * Customer Sales Items Collection
 * -------------------------------
 * Purpose : Store product-wise sales quantities (cases + pieces)
 *
 * Notes:
 * - Quantity is stored as:
 *    cases + pieces → raw
 *    quantity → derived (units)
 */

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type SaleItemDocument = HydratedDocument<SaleItem>;

export type SaleLineScheme = {
  schemeId: string;
  schemeName: string;
  schemeType: string;
  minimumQuantity?: number;
  minimumQuantityUnit?: 'CASE' | 'PIECE';
  discountPercent?: number;
  discountValue?: number;
  buyQty?: number;
  buyUnit?: 'CASE' | 'PIECE';
  discountAmount: number;
  freeQty: number;
  freeUnit?: 'CASE' | 'PIECE';
  freeProductId?: string;
  freeProductName?: string;
};

@Schema({ collection: 'sale_items', timestamps: true })
export class SaleItem {
  /* ================= REFERENCES ================= */

  @Prop({ ref: 'Sale', type: String, required: true, index: true })
  saleId!: string;

  @Prop({ type: String, required: true, index: true })
  compCode!: string;

  @Prop({ ref: 'Product', type: String, required: true, index: true })
  productId!: string;

  @Prop({ type: String, required: true })
  productName!: string;

  @Prop({ ref: 'ProductCategory', type: String, required: true })
  categoryId!: string;

  @Prop({ ref: 'ProductCategory', type: String, required: true })
  parentCategoryId!: string;

  @Prop({ ref: 'CustomerCategory', type: String, required: true, index: true })
  customerCategoryId!: string;

  @Prop({ type: String, enum: ['Y', 'N'], default: 'N' })
  isFocusedPack!: string;

  /* ================= QUANTITY ================= */

  @Prop({ type: Number, default: 0 })
  caseQty!: number;

  @Prop({ type: Number, default: 0 })
  pieceQty!: number;

  @Prop({ type: Number, required: true })
  quantity!: number;

  @Prop({ type: Number, required: true })
  netCases!: number;

  /* ================= RETURNS ================= */

  @Prop({ type: Number, default: 0 })
  returnCaseQty!: number;

  @Prop({ type: Number, default: 0 })
  returnPieceQty!: number;

  @Prop({ type: Number, default: 0 })
  returnQty!: number;

  /* ================= PRICE ================= */

  // 🔥 Base (source of truth)
  @Prop({ type: Number, required: true })
  piecePrice!: number;

  // 🔥 Derived snapshot
  @Prop({ type: Number, required: true })
  casePrice!: number;

  /* ================= WEIGHT ================= */

  // 🔥 Base (source of truth)
  @Prop({ type: Number, required: true })
  pieceNetWeight!: number;

  // 🔥 Derived snapshot
  @Prop({ type: Number, required: true })
  caseNetWeight!: number;

  /* ================= TOTALS ================= */

  @Prop({ type: Number, default: 0 })
  totalNetWeight!: number;

  @Prop({ type: Number, default: 0 })
  grossValue!: number;

  @Prop({ type: Number, default: 0 })
  totalValue!: number;

  /* ================= SCHEME ================= */

  // Applied scheme reference, if any category/sub-category/product/province/route/van wise scheme matched this line
  @Prop({ type: String, ref: 'Scheme' })
  schemeId?: string;

  @Prop({ type: String, trim: true })
  schemeName?: string;

  @Prop({ type: String, trim: true })
  schemeType?: string;

  @Prop({ type: Number, default: 0 })
  schemeMinimumQuantity?: number;

  @Prop({ type: String, enum: ['CASE', 'PIECE'] })
  schemeMinimumQuantityUnit?: 'CASE' | 'PIECE';

  @Prop({ type: Number })
  schemeDiscountPercent?: number;

  @Prop({ type: Number })
  schemeDiscountValue?: number;

  @Prop({ type: Number })
  schemeBuyQty?: number;

  @Prop({ type: String, enum: ['CASE', 'PIECE'] })
  schemeBuyUnit?: 'CASE' | 'PIECE';

  @Prop({ type: Number, default: 0 })
  schemeDiscountAmount?: number;

  @Prop({ type: Number, default: 0 })
  schemeFreeQty?: number;

  @Prop({ type: String, enum: ['CASE', 'PIECE'] })
  schemeFreeUnit?: 'CASE' | 'PIECE';

  @Prop({ ref: 'Product', type: String })
  schemeFreeProductId?: string;

  @Prop({ type: String, trim: true })
  schemeFreeProductName?: string;

  /**
   * Every scheme applied to this line (several can apply together). The
   * scheme* fields above describe the main one for older readers.
   */
  @Prop({ type: [Object], default: [] })
  appliedSchemes?: SaleLineScheme[];

  /* ================= CONVERSION ================= */

  @Prop({ required: true, type: Number })
  unitQtyInCase!: number;
}

export const SaleItemSchema = SchemaFactory.createForClass(SaleItem);

/* ======================================================
 * INDEXES
 * ====================================================== */

// ✅ One product per sale
SaleItemSchema.index(
  { saleId: 1, productId: 1 },
  { unique: true, name: 'unique_customer_sales_product' },
);
