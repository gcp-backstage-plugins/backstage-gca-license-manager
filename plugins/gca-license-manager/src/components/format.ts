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

/**
 * The codes of the backend's error envelope that guarantee that a call changed nothing: each is answered before any
 * write, or rolls it back. Every other answer (a 5xx, a proxy's page, a timeout, a cut connection) leaves it unknown.
 */
const CHANGED_NOTHING = new Set([
  'INVALID_REQUEST',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'PROJECT_OUT_OF_SCOPE',
  'NOT_FOUND',
  'CONFLICT',
  'LOCKED',
  'UPSTREAM_UNAVAILABLE',
]);
export const changedNothing = (error: ErrorText) =>
  CHANGED_NOTHING.has(error.code);

/** Where the read that follows a call stands. */
export type ReadState = 'reading' | 'read' | 'failed';

/** What a page says of the read that follows an answer that left the outcome unknown. */
export function readAgain(state: ReadState): string {
  if (state === 'reading') return 'It is being read again.';
  if (state === 'failed')
    return 'It could not be read again: retry, and check it before you act again.';
  return 'Read again: what you see below is what is recorded now. A slow server may still change it.';
}
