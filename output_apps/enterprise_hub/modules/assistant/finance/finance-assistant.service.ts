import { BadRequestException, HttpException, HttpStatus, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { AuthenticatedRequest } from '../../auth/guards/jwt-auth.guard';
import { CountryPackResolver } from '../../country_packs/country-pack.resolver';
import { RequestWithCountryPack } from '../../country_packs/country-pack.context';
import { CountryPackNotFoundError, CountryPack } from '../../country_packs/country-pack.types';
import { CaptureLlmService } from '../../invoice_capture/services/capture-llm.service';
import { sniffAudio } from '../../invoice_capture/domain/source';
import { requireTenantId } from '../../tenants/tenant-context';
import { ASSISTANT_MAX_MESSAGE_CHARS } from '../constants/assistant.constants';
import { FinanceChatDto, FinanceChatResponseDto, FinanceTranscribeResponseDto } from '../dto/finance-chat.dto';
import { AssistantProfile, AssistantService, sanitizeAssistantInput } from '../services/assistant.service';
import { AssistantLlmService } from '../services/assistant-llm.service';
import { AssistantRateLimiterService } from '../services/assistant-rate-limiter.service';
import { buildFinanceContext, FinanceContext, FinanceLanguage } from './finance-context';
import { FINANCE_ABSTAIN, FINANCE_INCOMPLETE, FINANCE_NO_ANSWER, FINANCE_RATE_LIMITED, FINANCE_TABLE_ONLY } from './finance-i18n';
import { buildFinanceSystemPrompt, financeRetryPrompt } from './finance-prompt';
import { FinanceToolsService } from './finance-tools.service';

/** Largest voice upload (about a minute of compressed speech). The client also stops recording at 60 s. */
export const FINANCE_VOICE_MAX_BYTES = 4 * 1024 * 1024;

export interface UploadedVoice {
  buffer: Buffer;
  size: number;
}

/**
 * Finance assistant for the CEO: the same tool-calling loop as the business assistant, but with a fixed
 * allowlist of read-only finance tools, a system prompt in the language of the company and the currency
 * and calendar of its country pack. Voice questions are transcribed here and then sent as normal questions.
 */
@Injectable()
export class FinanceAssistantService {
  constructor(
    private readonly assistant: AssistantService,
    private readonly tools: FinanceToolsService,
    private readonly rateLimiter: AssistantRateLimiterService,
    @Optional() private readonly packs?: CountryPackResolver,
    @Optional() private readonly capture?: CaptureLlmService,
    @Optional() private readonly llm?: AssistantLlmService,
  ) {}

  /** EU routing is only enforced when the EU tenant profile is on; then EU companies get EU-resident providers only. */
  private euRouting(ctx: FinanceContext): boolean {
    return ctx.euTenant && this.llm?.euProfileActive() === true;
  }

  /** The speech to text role is not an EU-resident provider, so voice is off for EU companies while EU routing is on. */
  voiceAvailable(ctx: FinanceContext): boolean {
    return !this.euRouting(ctx);
  }

  /**
   * Pack of the tenant of the JWT. The country pack interceptor already resolved it for this request; the
   * resolver is the fallback. A tenant whose country has no pack is refused: guessing the default pack would
   * show rial and Jalali figures to a company that keeps its books in another currency. Without any resolver
   * (unit tests only) the platform default pack applies.
   */
  private async resolvePack(request: AuthenticatedRequest, tenantId: string): Promise<CountryPack | null> {
    const attached = (request as AuthenticatedRequest & RequestWithCountryPack).countryPack;
    if (attached) return attached;
    if (!this.packs) return null;
    try {
      return await this.packs.resolveForTenant(tenantId);
    } catch (error) {
      if (error instanceof CountryPackNotFoundError) {
        throw new ServiceUnavailableException('The finance assistant is not available for the country of this company yet.');
      }
      throw error;
    }
  }

  async context(request: AuthenticatedRequest, hint?: string): Promise<FinanceContext> {
    return buildFinanceContext(request, await this.resolvePack(request, requireTenantId(request)), hint);
  }

  /** The limiter speaks Persian; answer a 429 in the language of the user. */
  private localiseRateLimit(error: unknown, language: FinanceLanguage): never {
    if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
      const body = error.getResponse();
      const extra = typeof body === 'object' && body ? (body as Record<string, unknown>) : {};
      throw new HttpException({ ...extra, message: FINANCE_RATE_LIMITED[language] }, HttpStatus.TOO_MANY_REQUESTS);
    }
    throw error;
  }

  async chat(request: AuthenticatedRequest, dto: FinanceChatDto, now: Date = new Date()): Promise<FinanceChatResponseDto> {
    const ctx = await this.context(request, dto.language);
    const runner = this.tools.forContext(ctx, now);
    const profile: AssistantProfile = {
      tools: runner,
      systemPrompt: buildFinanceSystemPrompt(ctx, now),
      abstainMessage: FINANCE_ABSTAIN[ctx.language],
      tableOnlyMessage: FINANCE_TABLE_ONLY[ctx.language],
      retryPrompt: (unsupported) => financeRetryPrompt(ctx, unsupported),
      noAnswerMessage: FINANCE_NO_ANSWER[ctx.language],
      incompleteMessage: FINANCE_INCOMPLETE[ctx.language],
      llmOptions: this.euRouting(ctx) ? { euTenant: true } : undefined,
    };
    const base = await this.assistant.chat(request, dto, now, profile).catch((error) => this.localiseRateLimit(error, ctx.language));
    const { tables, meta } = runner.collected();
    return {
      ...base,
      language: ctx.language,
      direction: ctx.direction,
      currency: ctx.currency,
      numberLocale: ctx.numberLocale,
      tables,
      meta,
    };
  }

  /**
   * Speech to text for the mic button. The audio type is sniffed from the bytes (the client mime type is never
   * trusted), size is capped, and it has its own hourly bucket so one voice question does not cost two chat questions.
   */
  async transcribe(request: AuthenticatedRequest, file: UploadedVoice | undefined, languageHint?: string): Promise<FinanceTranscribeResponseDto> {
    const tenantId = requireTenantId(request);
    if (!file || !file.buffer?.length) {
      throw new BadRequestException('An audio file is required.');
    }
    if (file.size > FINANCE_VOICE_MAX_BYTES) {
      throw new BadRequestException('The recording is too long.');
    }
    const format = sniffAudio(file.buffer);
    if (!format) {
      throw new BadRequestException('Unsupported audio format.');
    }
    if (!this.capture) {
      throw new ServiceUnavailableException('Speech to text is not available.');
    }
    const ctx = await this.context(request, languageHint);
    if (!this.voiceAvailable(ctx)) {
      // AI data policy, eu_tenant profile: refuse rather than send the audio to a non-EU provider.
      throw new ServiceUnavailableException('Voice questions are not available for EU companies yet.');
    }
    await this.rateLimiter.consume(tenantId, Date.now(), 'voice').catch((error) => this.localiseRateLimit(error, ctx.language));
    const call = await this.capture.transcribe(file.buffer, format, ctx.language satisfies FinanceLanguage);
    const text = sanitizeAssistantInput(call.content ?? '').trim().slice(0, ASSISTANT_MAX_MESSAGE_CHARS);
    if (!text) {
      throw new ServiceUnavailableException('No speech was recognised.');
    }
    return { text };
  }
}
