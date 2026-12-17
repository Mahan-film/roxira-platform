import { apiDownloadWithParams, apiRequest } from "@/lib/api/http-client";
import { API_PROXY_BASE_PATH } from "@/lib/api/config";

const BASE = `${API_PROXY_BASE_PATH}/enterprise-hub/parties`;

export type PartyRole = "customer" | "supplier" | "both";
export type CustomerGroup = "consumer" | "wholesale" | "partner";

/** Mirrors PartyResponseDto (modules/parties/dto/party.dto.ts). */
export interface Party {
  id: number;
  code: string;
  name: string;
  role: PartyRole;
  nationalId: string | null;
  economicCode: string | null;
  phone: string | null;
  email: string | null;
  active: boolean;
  creditLimit: string;
  customerGroup: CustomerGroup;
  createdAt: string;
  updatedAt: string;
}

export interface PartyListResponse {
  data: Party[];
  total: number;
}

export interface PartyQuery {
  role?: PartyRole;
  active?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface CreatePartyBody {
  code: string;
  name: string;
  role: PartyRole;
  nationalId?: string;
  economicCode?: string;
  phone?: string;
  email?: string;
  active?: boolean;
  creditLimit?: string;
  customerGroup?: CustomerGroup;
}

/** The code is the identity of a party and cannot be updated. */
export type UpdatePartyBody = Partial<Omit<CreatePartyBody, "code">>;

/** فهرست طرف‌حساب‌ها — GET /enterprise-hub/parties */
export function listParties(query: PartyQuery = {}, signal?: AbortSignal): Promise<PartyListResponse> {
  return apiRequest<PartyListResponse>(BASE, {
    method: "GET",
    searchParams: {
      role: query.role,
      active: query.active === undefined ? undefined : String(query.active),
      search: query.search,
      limit: query.limit,
      offset: query.offset,
    },
    signal,
  });
}

/** ثبت طرف‌حساب — POST /enterprise-hub/parties (module: crm) */
export function createParty(body: CreatePartyBody, signal?: AbortSignal): Promise<Party> {
  return apiRequest<Party>(BASE, { method: "POST", body, signal });
}

/** ویرایش طرف‌حساب — PUT /enterprise-hub/parties/:id (module: crm) */
export function updateParty(id: number, body: UpdatePartyBody, signal?: AbortSignal): Promise<Party> {
  return apiRequest<Party>(`${BASE}/${id}`, { method: "PUT", body, signal });
}

/** خروجی اکسل فهرست — GET /enterprise-hub/parties/export (saves parties.xlsx in the browser) */
export async function downloadPartiesXlsx(query: PartyQuery = {}): Promise<void> {
  const blob = await apiDownloadWithParams(`${BASE}/export`, {
    role: query.role,
    active: query.active === undefined ? undefined : String(query.active),
    search: query.search,
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "parties.xlsx";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
