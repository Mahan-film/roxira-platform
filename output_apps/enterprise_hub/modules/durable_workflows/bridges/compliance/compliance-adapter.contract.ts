export type ComplianceJurisdiction = 'IR' | 'DE' | 'MY';

export type ComplianceSubmissionResult = {
  jurisdiction: ComplianceJurisdiction;
  tenantId: string;
  documentId: string;
  accepted: boolean;
  referenceCode: string;
};

export type CountryComplianceAdapter<TDocument, TResult extends ComplianceSubmissionResult> = {
  readonly jurisdiction: ComplianceJurisdiction;
  readonly standardName: string;
  submitDocument: (tenantId: string, doc: TDocument) => Promise<TResult>;
  compensateDocument?: (tenantId: string, doc: TDocument, reason: string) => Promise<void>;
};
