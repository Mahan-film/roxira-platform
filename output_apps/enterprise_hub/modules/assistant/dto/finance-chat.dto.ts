import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { FINANCE_LANGUAGES } from '../finance/finance-context';
import { AssistantChatDto } from './assistant-chat.dto';
import { AssistantChatResponseDto } from './assistant-response.dto';

/** Body of POST /enterprise-hub/assistant/finance/chat. No tenant or company field: both come from the JWT. */
export class FinanceChatDto extends AssistantChatDto {
  @ApiPropertyOptional({ enum: FINANCE_LANGUAGES, description: 'Answer language hint; default is the language of the country pack' })
  @IsOptional()
  @IsIn([...FINANCE_LANGUAGES])
  language?: (typeof FINANCE_LANGUAGES)[number];
}

/** Body (multipart field) of POST /enterprise-hub/assistant/finance/transcribe, next to the file part. */
export class FinanceTranscribeDto {
  @ApiPropertyOptional({ enum: FINANCE_LANGUAGES, description: 'Spoken language hint; default is the language of the country pack' })
  @IsOptional()
  @IsIn([...FINANCE_LANGUAGES])
  language?: (typeof FINANCE_LANGUAGES)[number];
}

export class FinanceTableColumnDto {
  @ApiProperty() key: string;
  @ApiProperty() label: string;
  @ApiProperty({ enum: ['text', 'money', 'int', 'rate'] }) kind: 'text' | 'money' | 'int' | 'rate';
}

export class FinanceTableDto {
  @ApiProperty() tool: string;
  @ApiProperty({ type: [FinanceTableColumnDto] }) columns: FinanceTableColumnDto[];
  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: 'Cells of a column with kind money are exact decimal strings ("1234.50"), never floats; format them in the client. int and rate cells are numbers.',
  })
  rows: Array<Record<string, string | number | null>>;
  @ApiProperty({ description: 'ISO 4217 code of money cells' }) currency: string;
}

export class FinanceMetaDto {
  @ApiProperty() tool: string;
  @ApiProperty({ nullable: true, type: 'object', additionalProperties: true, description: '{ from, to, label } inclusive civil days; null for point-in-time data' })
  period: { from: string; to: string; label: string } | null;
  @ApiProperty({ nullable: true, type: String, description: 'Civil day the data was read at; null for a configured reference value without a date' }) asOf: string | null;
  @ApiProperty() currency: string;
  @ApiPropertyOptional() note?: string;
}

export class FinanceChatResponseDto extends AssistantChatResponseDto {
  @ApiProperty({ enum: FINANCE_LANGUAGES }) language: string;
  @ApiProperty({ enum: ['rtl', 'ltr'] }) direction: 'rtl' | 'ltr';
  @ApiProperty() currency: string;
  @ApiProperty({ description: 'BCP 47 tag for Intl formatting of numbers and dates in the client' }) numberLocale: string;
  @ApiProperty({ type: [FinanceTableDto] }) tables: FinanceTableDto[];
  @ApiProperty({ type: [FinanceMetaDto] }) meta: FinanceMetaDto[];
}

export class FinanceTranscribeResponseDto {
  @ApiProperty() text: string;
}
