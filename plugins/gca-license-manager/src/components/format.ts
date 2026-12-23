/** What the pages of the plugin share to put values and errors into words. */
import { GcaApiError } from '../api';

export const day = (iso: string | null | undefined) =>
  iso ? iso.slice(0, 10) : '';

export const plural = (n: number, word: string) =>
  `${n} ${word}${n === 1 ? '' : 's'}`;

export interface ErrorText {
  code: string;
  message: string;
  status?: number;
  details?: Record<string, unknown>;
}

export function errorText(e: unknown): ErrorText {
  if (e instanceof GcaApiError)
    return {
      code: e.code,
      message: e.message,
      status: e.status,
      details: e.details,
    };
  return {
    code: 'UNKNOWN',
    message: e instanceof Error ? e.message : String(e),
  };
}
