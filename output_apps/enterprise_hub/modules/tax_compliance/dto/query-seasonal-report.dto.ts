import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { ManualPurchaseDecreaseKind } from '../reports/r45-purchase-adjustment';

export type SeasonalExportScope = 'all' | 'off_system';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NON_NEGATIVE_INTEGER_RIAL = /^\d{1,16}$/;

/** Jalali year + quarter selecting a seasonal report period. */
export class QuerySeasonalReportDto {
  @ApiProperty({ description: 'سال شمسی', example: 1405 })
  @Type(() => Number)
  @IsInt({ message: 'سال باید عدد صحیح باشد.' })
  @Min(1300)
  @Max(1600)
  year: number;

  @ApiProperty({ description: 'فصل (۱ = فروردین تا خرداد … ۴ = دی تا اسفند)', example: 1 })
  @Type(() => Number)
  @IsInt({ message: 'فصل باید عدد صحیح باشد.' })
  @Min(1)
  @Max(4)
  quarter: number;

  @ApiPropertyOptional({
    enum: ['all', 'off_system'],
    default: 'all',
    description: 'فیلتر گزارش ماده ۱۶۹: همه اسناد یا فقط معاملات خارج از سامانه / خرد',
  })
  @IsOptional()
  @IsIn(['all', 'off_system'])
  scope?: SeasonalExportScope;
}

/** Query for seasonal VAT return draft with R45 manual purchase-decrease adjustment validation. */
export class VatReturnQueryDto extends QuerySeasonalReportDto {
  @ApiPropertyOptional({ description: 'مبلغ مشمول تعدیل دستی کاهش خرید (ریال صحیح غیرمنفی، فقط پیش از استقرار)' })
  @IsOptional()
  @Matches(NON_NEGATIVE_INTEGER_RIAL, {
    message: 'manualPurchaseDecreaseBase must be a non-negative integer rial string (up to 16 digits)',
  })
  manualPurchaseDecreaseBase?: string;

  @ApiPropertyOptional({ description: 'مالیات تعدیل دستی کاهش خرید (ریال صحیح غیرمنفی، فقط پیش از استقرار)' })
  @IsOptional()
  @Matches(NON_NEGATIVE_INTEGER_RIAL, {
    message: 'manualPurchaseDecreaseVat must be a non-negative integer rial string (up to 16 digits)',
  })
  manualPurchaseDecreaseVat?: string;

  @ApiPropertyOptional({ enum: ['pre_cutover_off_system', 'einvoice', 'post_cutover'] })
  @IsOptional()
  @IsIn(['pre_cutover_off_system', 'einvoice', 'post_cutover'])
  manualPurchaseDecreaseKind?: ManualPurchaseDecreaseKind;

  @ApiPropertyOptional({ description: 'آیا سند دارای شناسه مالیاتی الکترونیکی است؟' })
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = (obj as Record<string, unknown>)[key];
    if (raw === undefined || raw === '') return undefined;
    if (raw === 'true' || raw === true) return true;
    if (raw === 'false' || raw === false) return false;
    return raw;
  })
  @IsBoolean({ message: 'manualPurchaseDecreaseHasTaxId must be a boolean' })
  manualPurchaseDecreaseHasTaxId?: boolean;

  @ApiPropertyOptional({ example: '2025-03-01' })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'manualPurchaseDecreaseDocumentDate must be YYYY-MM-DD' })
  manualPurchaseDecreaseDocumentDate?: string;

  @ApiPropertyOptional({ example: '2026-03-21' })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'cutoverDate must be YYYY-MM-DD' })
  cutoverDate?: string;
}
