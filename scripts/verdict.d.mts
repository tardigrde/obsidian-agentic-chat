export interface Finder {
  state: string;
  count: number;
  locations?: string[];
}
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
export function parseFinder(text: string | null | undefined): Finder;
export function validateReview(review: unknown, finder: Finder): string[];
export function renderVerdict(input: { head: string; patch?: string | null; reviewer: string; finder: Finder; review: Review }): string;
