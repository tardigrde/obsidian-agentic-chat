export interface CodeComment {
  file: string;
  line: number;
  endLine: number;
  raw: string;
}

export function isFunctionalComment(text: string): boolean;
export function scanComments(text: string, filePath?: string): CodeComment[];
export function scanRawComments(text: string, filePath?: string): CodeComment[];
export function blankComments(text: string, filePath?: string): string;
