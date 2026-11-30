export interface MarketSharedReport {
  provider: 'mock' | 'openai';
  simulated: boolean;
  overallLevel: number | null;
  rubricVersion: string;
  summary: string;
  strengths: string[];
  practicePlan: string[];
  observations: {
    criterionId: string; level: number | null; rationale: string;
    evidence: { startUs: number; endUs: number; label: string }[];
    recommendation: string;
  }[];
  limitations: string[];
}
export interface MarketSharedReportResponse {
  grantId: string;
  report: MarketSharedReport;
  criteria: { id: string; title: string; weight: number; modality: 'audio' | 'visual' | 'both'; descriptors: readonly string[] }[];
}
