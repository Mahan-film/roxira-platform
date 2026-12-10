import { AccessAction, AccessModule } from '../../access/catalogue';
import { ModuleAccess, RequireAction } from '../../access/decorators';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  ServiceUnavailableException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '../../auth/guards/jwt-auth.guard';
import { requireTenantId } from '../../tenants/tenant-context';
import { FinanceChatDto, FinanceChatResponseDto, FinanceTranscribeDto, FinanceTranscribeResponseDto } from '../dto/finance-chat.dto';
import { FINANCE_VOICE_MAX_BYTES, FinanceAssistantService, UploadedVoice } from '../finance/finance-assistant.service';

/**
 * Finance assistant (CEO chat, typed or spoken). Read-only: the tenant comes from the JWT only and the
 * model can call a fixed allowlist of finance report tools, never write anything.
 */
@ApiTags('Assistant - finance assistant')
@ApiBearerAuth()
@ModuleAccess(AccessModule.ASSISTANT)
@Controller('enterprise-hub/assistant/finance')
export class FinanceAssistantController {
  constructor(
    private readonly finance: FinanceAssistantService,
    private readonly config: ConfigService,
  ) {}

  /** Same switch as the business assistant: off unless ASSISTANT_ENABLED is set. */
  private isEnabled(): boolean {
    const raw = String(this.config.get<string>('ASSISTANT_ENABLED', '') ?? '');
    return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
  }

  private requireEnabled(): void {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException('The assistant is not enabled.');
    }
  }

  @RequireAction(AccessAction.READ)
  @Get('context')
  @ApiOperation({ summary: 'Language, direction, currency and number locale of the finance assistant for this company' })
  async context(@Req() request: AuthenticatedRequest) {
    requireTenantId(request);
    const ctx = await this.finance.context(request);
    return {
      enabled: this.isEnabled(),
      language: ctx.language,
      direction: ctx.direction,
      currency: ctx.currency,
      numberLocale: ctx.numberLocale,
      voiceAvailable: this.finance.voiceAvailable(ctx),
      voiceMaxBytes: FINANCE_VOICE_MAX_BYTES,
      voiceMaxSeconds: 60,
    };
  }

  @RequireAction(AccessAction.READ)
  @Post('chat')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Ask the finance assistant a question; answer with period, data date and a small table' })
  @ApiResponse({ status: HttpStatus.OK, type: FinanceChatResponseDto })
  @ApiResponse({ status: HttpStatus.TOO_MANY_REQUESTS, description: 'Question limit of the company reached' })
  async chat(@Req() request: AuthenticatedRequest, @Body() dto: FinanceChatDto): Promise<FinanceChatResponseDto> {
    requireTenantId(request);
    this.requireEnabled();
    return this.finance.chat(request, dto);
  }

  @RequireAction(AccessAction.READ)
  @Post('transcribe')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: FINANCE_VOICE_MAX_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Transcribe a recorded voice question to text (the text is then sent to chat)' })
  @ApiResponse({ status: HttpStatus.OK, type: FinanceTranscribeResponseDto })
  async transcribe(
    @Req() request: AuthenticatedRequest,
    @UploadedFile() file: UploadedVoice | undefined,
    @Body() dto: FinanceTranscribeDto,
  ): Promise<FinanceTranscribeResponseDto> {
    requireTenantId(request);
    this.requireEnabled();
    return this.finance.transcribe(request, file, dto.language);
  }
}
