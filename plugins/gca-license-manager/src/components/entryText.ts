/** The words of the waiting list and of the delayed requests. */
import type {
  CloseResult,
  DelayedFor,
  EntrySource,
  PriorityClass,
  WaitingFor,
  EntryState,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';

export const PRIORITY_WORDS: Record<PriorityClass, string> = {
  normal: 'Normal',
  delayed: 'Delayed earlier',
  rollover: 'Lost a seat at a subscription change',
  'admin-reservation': 'Reserved by an administrator',
};

export const SOURCE_WORDS: Record<EntrySource, string> = {
  portal: 'This portal',
  imported: 'Imported',
  admin: 'Added by an administrator',
  'subscription-change': 'Subscription change',
};

export const WAITING_WORDS: Record<WaitingFor, string> = {
  seat: 'A free seat',
  'account-gone': 'Held: the directory no longer confirms the account',
  'check-failed': 'A directory check that does not succeed',
  'not-in-catalog': 'Not found in the catalog',
  'no-code': 'No eligibility code is allowed yet',
  'google-refused': 'Google refused the license manager',
  'shadow-mode': 'Shadow mode: nobody is served',
};

/** What a removal or an abandon answered, as told on the list read again. */
export const closeNotice = (result: CloseResult) => ({
  kind: result.outcome === 'CLOSED' ? ('success' as const) : ('info' as const),
  title: result.message,
});

/** What a dialog says of the e-mail that tells the person why. */
export function toldBy(shadowMode: boolean, closeEmail: boolean): string {
  if (shadowMode)
    return 'The person will read the reason on My license; in shadow mode no e-mail is sent.';
  if (!closeEmail)
    return 'The person will read the reason on My license; no e-mail is sent.';
  return 'The person will read the reason on My license and in an e-mail.';
}

export const DELAYED_WORDS: Record<DelayedFor, string> = {
  'next-retry': 'The next automatic retry',
  'account-gone': 'Held: the directory no longer confirms the account',
  'google-refused': 'Google refused the license manager',
  'not-in-catalog': 'Not found in the catalog',
  'no-code': 'No eligibility code is allowed yet',
  'shadow-mode': 'Shadow mode: nothing is retried',
};

export const STAGE_WORDS: Record<string, string> = {
  CREDENTIALS: 'Project access',
  LICENSE: 'License assignment',
};

/** What an entry read by its id says was done with it, and by whom. */
export function recordedWords(entry: EntryState): string {
  const by = entry.closedBy ? ` by ${entry.closedBy}` : '';
  const why = entry.closeReason ? ` Reason: ${entry.closeReason}` : '';
  const words: Record<string, string> = {
    WAITING: 'the request is still waiting.',
    PENDING: `the attempt is recorded: the request is still delayed (${entry.attempts} attempts).`,
    CANCELLED: `removed${by || ' from the list'}.${why}`,
    ABANDONED: `abandoned${by || ', without a license'}.${why}`,
    SERVED: 'the request was served.',
    DONE: 'the request was processed.',
    BUFFERED: 'the request left the list and is being assigned.',
    LEFT: 'the person left the list.',
  };
  return words[entry.state] ?? `the entry is ${entry.state.toLowerCase()}.`;
}
