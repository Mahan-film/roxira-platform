import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AccountingModule } from '../accounting/accounting.module';
import { ChequesModule } from '../cheques/cheques.module';
import { CurrencyModule } from '../currency/currency.module';
import { HrModule } from '../hr/hr.module';
import { TaxComplianceModule } from '../tax_compliance/tax-compliance.module';
import { McpModule } from '../../mcp/mcp.module';
import { redisClientProvider } from '../auth/providers/redis.provider';
import { InventoryModule } from '../inventory/inventory.module';
import { InvoiceCaptureModule } from '../invoice_capture/invoice-capture.module';
import { InvoicingModule } from '../invoicing/invoicing.module';
import { PartiesModule } from '../parties/parties.module';
import { TenantScope } from '../access/services/tenant-scope';
import { AssistantController } from './controllers/assistant.controller';
import { AssistantMemoryController } from './controllers/assistant-memory.controller';
import { FinanceAssistantController } from './controllers/finance-assistant.controller';
import { FinanceAssistantService } from './finance/finance-assistant.service';
import { FinanceToolsService } from './finance/finance-tools.service';
import { AssistantMemoryRepository } from './memory/assistant-memory.repository';
import { AssistantMemoryService } from './memory/assistant-memory.service';
import { AiInteractionRepository } from './repositories/ai-interaction.repository';
import { AssistantLlmService } from './services/assistant-llm.service';
import { AssistantMetricsService } from './metrics/assistant-metrics.service';
import { LedgerMetricSources } from './metrics/ledger-metric-sources';
import { METRIC_SOURCES } from './metrics/metric.types';
import { AssistantRateLimiterService } from './services/assistant-rate-limiter.service';
import { AssistantToolsService } from './services/assistant-tools.service';
import { AssistantService } from './services/assistant.service';

/**
 * ماژول دستیار هوشمند روی داده‌های خود سازمان (Business Suite فاز ۲).
 *
 * ابزارها از ابزارهای MCP موجود (#807) و سرویس‌های صورتحساب/انبار استفاده
 * می‌کنند؛ هیچ دسترسی مستقیم به پایگاه‌داده در این ماژول نیست و هیچ ماژولی
 * به این ماژول وابسته نیست (بدون چرخه - Rule #1).
 */
@Module({
  imports: [
    AccessModule,
    McpModule,
    InvoicingModule,
    InventoryModule,
    AccountingModule,
    ChequesModule,
    HrModule,
    TaxComplianceModule,
    CurrencyModule,
    PartiesModule,
    InvoiceCaptureModule,
  ],
  controllers: [AssistantController, AssistantMemoryController, FinanceAssistantController],
  providers: [
    AssistantService,
    AssistantMemoryService,
    AssistantMemoryRepository,
    AiInteractionRepository,
    TenantScope,
    AssistantToolsService,
    FinanceToolsService,
    FinanceAssistantService,
    AssistantLlmService,
    AssistantMetricsService,
    LedgerMetricSources,
    { provide: METRIC_SOURCES, useExisting: LedgerMetricSources },
    AssistantRateLimiterService,
    redisClientProvider,
  ],
  exports: [
    AssistantService,
    AssistantMemoryService,
    AiInteractionRepository,
    AssistantToolsService,
  ],
})
export class AssistantModule {}
