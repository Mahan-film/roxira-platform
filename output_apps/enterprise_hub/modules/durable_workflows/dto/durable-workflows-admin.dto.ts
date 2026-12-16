import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class ListDeadLettersQueryDto {
  @ApiPropertyOptional({ description: 'Filter DLQ entries by workflow name' })
  @IsOptional()
  @IsString()
  @MaxLength(160)
  workflowName?: string;

  @ApiPropertyOptional({ description: 'Maximum rows to return (1-200)', default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ReplayDeadLetterDto {
  @ApiPropertyOptional({ description: 'Additional retry attempts granted on replay (1-20)', default: 3 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  additionalAttempts?: number;
}

export class CancelWorkflowDto {
  @ApiProperty({ description: 'Operator reason for cancelling the workflow' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(400)
  reason!: string;
}

export class EmitWorkflowEventDto {
  @ApiProperty({ description: 'Event key awaited by ctx.waitForEvent()' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  eventKey!: string;

  @ApiProperty({ description: 'JSON payload delivered to the waiting workflow' })
  @IsObject()
  payload!: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'Resume waiting workflow immediately when handler is registered', default: true })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (value === undefined || value === null ? value : value === 'true' || value === true))
  @IsBoolean()
  autoResume?: boolean;
}
