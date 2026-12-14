import { apiRequest, apiUpload } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH, ASSISTANT_RESOURCE_PATH } from "@/lib/api/config";
import type {
  FinanceChatRequest,
  FinanceChatResponse,
  FinanceContext,
  FinanceTranscribeResponse,
} from "@/types/finance-assistant";

// Same-origin proxy; no key ever reaches this bundle.
const FINANCE_ENDPOINT = `${API_PROXY_BASE_PATH}/${ASSISTANT_RESOURCE_PATH}/finance`;

/** Language, direction and currency of the company - GET .../finance/context */
export const fetchFinanceContext = (signal?: AbortSignal): Promise<FinanceContext> =>
  apiRequest<FinanceContext>(`${FINANCE_ENDPOINT}/context`, { signal });

/** Ask a question - POST .../finance/chat */
export const askFinanceAssistant = (
  payload: FinanceChatRequest,
  signal?: AbortSignal,
): Promise<FinanceChatResponse> =>
  apiRequest<FinanceChatResponse>(`${FINANCE_ENDPOINT}/chat`, {
    method: "POST",
    body: payload,
    signal,
  });

/** Speech to text for the mic button - POST .../finance/transcribe (multipart, field "file"). */
export function transcribeFinanceVoice(
  file: File,
  language?: string,
  signal?: AbortSignal,
): Promise<FinanceTranscribeResponse> {
  const form = new FormData();
  form.append("file", file);
  if (language) form.append("language", language);
  return apiUpload<FinanceTranscribeResponse>(`${FINANCE_ENDPOINT}/transcribe`, form, signal);
}
