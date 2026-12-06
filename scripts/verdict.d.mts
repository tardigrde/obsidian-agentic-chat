export interface ReviewFinding {
  source?: string;
  file?: string;
  line?: number | string;
  claim?: string;
  status?: string;
  blocks?: boolean;
  command?: string;
  output?: string;
}
export interface Review {
  behaviorChange?: string;
  witness?: string;
  findings: ReviewFinding[];
}
export function validateReview(review: unknown): string[];
export function renderVerdict(input: { head: string; patch?: string | null; reviewer: string; review: Review }): string;
