/** What the pages of the plugin share to put values and errors into words. */
import type { CSSProperties } from 'react';
import { GcaApiError } from '../api';

/**
 * Error texts under this element in the darker red of the theme: its default one has 4.03:1 of contrast on the light
 * theme, below the 4.5 of small text.
 */
export const READABLE_ERRORS = {
  '--bui-fg-danger': 'var(--bui-fg-danger-on-bg)',
} as CSSProperties;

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
