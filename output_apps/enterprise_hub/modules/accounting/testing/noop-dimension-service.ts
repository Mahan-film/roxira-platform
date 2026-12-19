import { DimensionService } from '../services/dimension.service';

/**
 * Test double for specs that build AccountingService by hand and do not exercise dimension
 * rules (T181). AccountingService refuses to post without a DimensionService, so unit and pg
 * specs pass this instead of omitting it.
 */
export const noopDimensionService = {
  hasActiveRules: async () => false,
  validateLineRules: async () => undefined,
} as unknown as DimensionService;
