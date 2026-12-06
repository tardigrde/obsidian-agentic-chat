export function buildReviewPrompt(input: {
  pr: string | number;
  work: string;
  head: string;
  out: string;
  focus: string;
  ciPrFile?: string | null;
}): string;
