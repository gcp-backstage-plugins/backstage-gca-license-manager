/**
 * Plain-text templates of the user notifications (spec §8.5; events of spec §10 `notifications.events`). Every e-mail
 * ends with the user guide link, hidden when the link is empty (fork-lessons-brief §6). The texts follow the oracle's
 * e-mails (oracle: internal/service/notify.go:170-297 at 1cb8855), without a company name.
 *
 * Plain text only, no HTML part: what a user typed is never interpreted as markup, and it is indented or kept on one
 * line so that it cannot pose as a line of the message. E-mails to administrators end with the administrator guide
 * link instead (ADR 0004 §9).
 */

export const GCA_EVENTS = [
  'requestEscalated',
  'requestApproved',
  'requestRejected',
  'requestExpired',
  'licenseAssigned',
  'queued',
  'buffered',
  'idleWarning',
  'expiryReminder',
  'removedUnused',
  'removedExpired',
  'removedAdmin',
  'removedSubscription',
  'licenseReserved',
  'adminNewEscalation',
  'requestFailed',
  'adminAccessRefused',
  'adminAccessLeftOut',
  'adminRequestHeld',
  'requestCancelled',
] as const;
export type GcaEvent = (typeof GCA_EVENTS)[number];

export interface NotificationVars {
  email: string;
  at: Date;
  /** The administrator who approved, reserved or removed (assigned-by on every path). */
  actor?: string;
  reason?: string;
  /** A waiting renewal was closed at the end of its license: the day it ended. */
  licenseEndedAt?: Date;
  /** The request that replaced it: until when an administrator can agree. */
  decideBy?: Date;
  expiresAt?: Date;
  durationLabel?: string;
  unusedDays?: number;
  daysLeft?: number;
  idleRemovalAt?: Date;
  queuePosition?: number;
  stage?: string;
  /** The message goes to an administrator (`email` is theirs): it ends with the administrator guide link. */
  toAdmin?: boolean;
  /** Whom an administrator alert is about, and what they typed to escalate. */
  requester?: string;
  external?: boolean;
  /** The `policy.accounts` settings that made the requester external or unconfirmed: keys, never values. */
  externalSettings?: string;
  checkReason?: string;
  orgUnit?: string;
  project?: string;
  comment?: string;
  requestId?: number;
  /** The request asks to extend a license that is still active; `expiresAt` is its end. */
  renewal?: boolean;
  /** The closed request was delayed (recovery buffer), not in the waiting list. */
  delayed?: boolean;
  /** The call Google refused and its code or status; never a person. */
  refusedCall?: string;
  /**
   * Google had given the license of the held request, recorded without the group access: what became of the access
   * added for the request. `manual`: which it was could not be told.
   */
  recordedAccess?: 'taken' | 'pending' | 'manual' | 'none';
  /** The license holders an administrator alert is about. */
  holders?: string[];
  /** The last administrator alert of this kind sent to this address within the hour. */
  lastAlert?: boolean;
}

const day = (d?: Date) => (d ? d.toISOString().slice(0, 10) : '');

/** Typed text on one line. */
const inline = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim();

/** Typed text over several lines, each indented under its label. */
const block = (s?: string) =>
  (s ?? '')
    .trim()
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .map(l => `    ${l}`)
    .join('\n');

/** The alerts never dropped past the hourly bound: they wait and leave in one e-mail. */
export const GROUPED_EVENTS: readonly GcaEvent[] = [
  'adminRequestHeld',
  'adminAccessLeftOut',
];

/** How many holders one alert names. */
const HOLDERS_NAMED = 20;

const RECORDED =
  'Google had already given this license: it is recorded without the group access';
const RECORDED_WITHOUT_ACCESS = {
  taken: `${RECORDED}, and the access added for this request is taken back.`,
  pending: `${RECORDED}. The access added for this request could not be taken back yet: it is tried again at each run.`,
  manual: `${RECORDED}. Whether access was added for this request could not be told, and it could not be taken back: remove it by hand in the access groups.`,
  none: `${RECORDED}. No access was added for this request.`,
};

function adminRequestHeld(v: NotificationVars): [string, string[]] {
  const release =
    'Each is served once the directory confirms the account again. Else remove it (Waiting list) or abandon it (Delayed requests).';
  if ((v.holders?.length ?? 0) > 1)
    return [
      `Gemini Code Assist: ${v.holders!.length} requests held`,
      [
        'Requests of these people were accepted earlier, and the directory no longer knows their account or names it inactive: no license is given, save one Google had already given, said beside the address.',
        ...v.holders!.map(h => `    ${inline(h)}`),
        release,
      ],
    ];
  const who = inline(v.requester ?? v.holders?.[0]);
  const why = `The request of ${who} was accepted earlier, and the directory no longer knows the account or names it inactive`;
  if (v.recordedAccess)
    return [
      `Gemini Code Assist: license recorded without access, ${who}`,
      [
        `${why}.`,
        RECORDED_WITHOUT_ACCESS[v.recordedAccess],
        'Check the access groups, and remove the license if they should not have it.',
      ],
    ];
  return [
    `Gemini Code Assist: request held, ${who}`,
    [`${why}: no license is given.`, release],
  ];
}

function adminAccessLeftOut(v: NotificationVars): [string, string[]] {
  const holders = v.holders ?? [];
  const more = holders.length - HOLDERS_NAMED;
  return [
    'Gemini Code Assist: access not given back to license holders',
    [
      'These license holders miss an access group and are not added to it: the directory does not confirm them since its last re-check.',
      ...holders.slice(0, HOLDERS_NAMED).map(h => `    ${inline(h)}`),
      more > 0
        ? `and ${more} more (audit action license.access.left_out).`
        : '',
      'Have their directory record corrected, or check whether they should keep their license.',
    ],
  ];
}

/** One alert for several escalated requests that nobody was told of yet. */
function escalationsWaiting(holders: string[]): [string, string[]] {
  const more = holders.length - HOLDERS_NAMED;
  return [
    `Gemini Code Assist: ${holders.length} requests to review`,
    [
      'These people escalated a Gemini Code Assist license request, and no administrator was told yet:',
      ...holders.slice(0, HOLDERS_NAMED).map(h => `    ${inline(h)}`),
      more > 0 ? `and ${more} more.` : '',
      'Each waits for the decision of an administrator, in Escalated requests.',
    ],
  ];
}

function adminEscalation(v: NotificationVars): [string, string[]] {
  if (v.holders) return escalationsWaiting(v.holders);
  const who = `${inline(v.requester)}${
    v.external ? ' (external account)' : ''
  }`;
  return [
    `New Gemini Code Assist ${
      v.renewal ? 'renewal' : 'request'
    } to review: ${inline(v.requester)}`,
    [
      v.renewal
        ? `${who} escalated the renewal of a Gemini Code Assist license, which ends on ${day(
            v.expiresAt,
          )}.`
        : `${who} escalated a Gemini Code Assist license request.`,
      `Why not automatic: ${inline(v.checkReason) || 'Not provided'}`,
      ...(v.externalSettings ? [`Setting: ${inline(v.externalSettings)}`] : []),
      `Organization unit: ${inline(v.orgUnit) || 'Not provided'}`,
      `Project: ${inline(v.project) || 'Not provided'}`,
      'Reason:',
      block(v.reason || 'Not provided'),
      v.comment ? 'Comment:' : '',
      v.comment ? block(v.comment) : '',
      'It waits for the decision of an administrator.',
    ],
  ];
}

function adminAccessRefused(v: NotificationVars): [string, string[]] {
  return [
    'Google refuses the Gemini Code Assist license manager',
    [
      `Google refused a call of the license manager on ${day(v.at)}: ${inline(
        v.refusedCall,
      )}.`,
      `It was noticed at request #${v.requestId}. Requests are kept waiting until the access is repaired.`,
      'Check the permissions and the credential of the identity of the license manager (docs/iam-permissions.md of the plugin).',
    ],
  ];
}

/** The e-mails to the holder about the renewal of a license; `undefined`: the event has no other wording. */
function renewal(
  event: GcaEvent,
  v: NotificationVars,
): [string, string[]] | undefined {
  const unchanged = `Your license is unchanged: it ends on ${day(
    v.expiresAt,
  )}.`;
  switch (event) {
    case 'requestEscalated':
      return [
        'Your Gemini Code Assist renewal is under review',
        [
          'Your renewal was sent to the license administrators with your justification.',
          unchanged,
          'You will receive an e-mail when they decide.',
        ],
      ];
    case 'requestApproved':
      return [
        'Your Gemini Code Assist renewal is approved',
        [
          `Your renewal was approved${v.actor ? ` by ${v.actor}` : ''}.`,
          `Your license now ends on ${day(v.expiresAt)}.`,
        ],
      ];
    case 'requestRejected':
      return [
        'Your Gemini Code Assist renewal was rejected',
        [
          `Your renewal was rejected${v.actor ? ` by ${v.actor}` : ''}.`,
          `Reason: ${v.reason ?? ''}`,
          unchanged,
        ],
      ];
    case 'requestExpired':
      return [
        'Your Gemini Code Assist renewal request expired',
        [
          'No administrator decided on your renewal request in time.',
          unchanged,
        ],
      ];
    case 'removedSubscription': {
      const [subject, lines] = body(event, v);
      return [subject, [...lines, 'Your renewal request is closed.']];
    }
    default:
      return undefined;
  }
}

/** A request a job ended as FAILED; the technical error itself is for the logs, never e-mailed. */
function requestFailed(v: NotificationVars): [string, string[]] {
  if (v.requester === undefined)
    return [
      'Your Gemini Code Assist request could not be completed',
      [
        `Your request of ${day(
          v.at,
        )} could not be completed because of a technical error.`,
        'It is closed and will not be retried: you are no longer waiting for a license from it.',
        'You can submit a new request from the portal, or contact an administrator.',
      ],
    ];
  return [
    `A Gemini Code Assist request failed: ${inline(v.requester)}`,
    [
      `The request #${v.requestId} of ${inline(v.requester)}, made on ${day(
        v.at,
      )}, could not be completed${
        v.stage
          ? ` (step: ${
              v.stage === 'CREDENTIALS'
                ? 'project access'
                : 'license assignment'
            })`
          : ''
      }.`,
      'It is closed and will not be retried.',
    ],
  ];
}

/** The end of a license whose renewal no administrator had answered: the one e-mail about it. */
function ended(event: GcaEvent, v: NotificationVars): [string, string[]] {
  const lines = [
    `Your license ended on ${day(
      v.licenseEndedAt,
    )}, before an administrator answered your renewal.`,
  ];
  if (event === 'removedAdmin')
    return [
      'Your Gemini Code Assist license was removed',
      [
        `Your license was removed by ${v.actor ?? 'an administrator'}.`,
        'Your renewal request is closed.',
      ],
    ];
  if (event === 'removedUnused')
    lines.push('It was removed because it was not used.');
  lines.push(
    v.decideBy
      ? `An administrator has to agree before ${day(
          v.decideBy,
        )}, or the request expires.`
      : 'An administrator has to agree before a license can be given to you.',
    'If they agree, your place in the waiting list dates from the day your license ended.',
  );
  return [
    'Your Gemini Code Assist license ended while your renewal waited',
    lines,
  ];
}

function body(event: GcaEvent, v: NotificationVars): [string, string[]] {
  switch (event) {
    case 'requestEscalated':
      return [
        'Your Gemini Code Assist request is under review',
        [
          'Your request was sent to the license administrators with your justification.',
          'You will receive an e-mail when they decide.',
        ],
      ];
    case 'requestApproved':
      return [
        'Your Gemini Code Assist request is approved',
        [
          `Your request was approved${v.actor ? ` by ${v.actor}` : ''}.`,
          v.queuePosition
            ? `No license can be assigned yet: you are #${v.queuePosition} in the waiting list.`
            : 'The license is being assigned.',
        ],
      ];
    case 'requestRejected':
      return [
        'Your Gemini Code Assist request was rejected',
        [
          `Your request was rejected${v.actor ? ` by ${v.actor}` : ''}.`,
          `Reason: ${v.reason ?? ''}`,
          'You can submit a new request from the portal.',
        ],
      ];
    case 'requestExpired':
      return [
        'Your Gemini Code Assist request expired',
        [
          `No administrator decided on your request of ${day(v.at)} in time.`,
          'It is closed: nothing was granted.',
          'You can submit a new request from the portal.',
        ],
      ];
    case 'licenseAssigned':
      return [
        'Your Gemini Code Assist license is active',
        [
          'Your Gemini Code Assist license is active.',
          v.durationLabel ? `Duration: ${v.durationLabel}.` : '',
          v.expiresAt ? `Planned end: ${day(v.expiresAt)}.` : '',
          v.actor ? `Provided by: ${v.actor}.` : '',
          v.unusedDays
            ? `A license not used for ${v.unusedDays} days is removed and goes back to the pool.`
            : '',
        ],
      ];
    case 'licenseReserved':
      return [
        'A Gemini Code Assist license is reserved for you',
        [
          `${v.actor ?? 'An administrator'} reserved a license for you.`,
          'It is not removed for inactivity; it ends at its planned end date.',
          v.expiresAt ? `Planned end: ${day(v.expiresAt)}.` : '',
        ],
      ];
    case 'queued':
      return [
        'You are in the Gemini Code Assist waiting list',
        [
          `The license pool is exhausted. Your request is validated and you are #${
            v.queuePosition ?? '?'
          } in the waiting list.`,
          'You will receive an e-mail when a license is assigned to you.',
        ],
      ];
    case 'buffered':
      return [
        'Your Gemini Code Assist request is delayed',
        [
          `Google did not answer in time (${
            v.stage === 'CREDENTIALS' ? 'project access' : 'license assignment'
          }). Your request keeps its seat and is retried automatically.`,
        ],
      ];
    case 'idleWarning':
      return [
        'Your Gemini Code Assist license is unused',
        [
          'Your Gemini Code Assist license has not been used recently.',
          `Without usage it is removed on ${day(v.idleRemovalAt)}.`,
        ],
      ];
    case 'expiryReminder':
      return [
        `Your Gemini Code Assist license ends in ${v.daysLeft ?? ''} days`,
        [
          `Your license ends on ${day(v.expiresAt)}.`,
          'You can renew it from the portal before that date.',
        ],
      ];
    case 'removedUnused':
      return [
        'Your Gemini Code Assist license was removed',
        [
          `Your license was removed: it was not used for the last ${
            v.unusedDays ?? ''
          } days.`,
          'You can submit a new request from the portal.',
        ],
      ];
    case 'removedExpired':
      return [
        'Your Gemini Code Assist license was removed',
        [
          'Your license was removed: the requested duration has elapsed.',
          'You can submit a new request from the portal.',
        ],
      ];
    case 'removedAdmin':
      return [
        'Your Gemini Code Assist license was removed',
        [
          `Your license was removed by ${v.actor ?? 'an administrator'}.`,
          v.reason ? `Reason: ${v.reason}` : '',
        ],
      ];
    case 'requestCancelled':
      return [
        'Your Gemini Code Assist request was closed',
        [
          `${v.actor ?? 'An administrator'} ${
            v.delayed
              ? 'closed your delayed request'
              : 'removed your request from the waiting list'
          }.`,
          `Reason: ${v.reason ?? ''}`,
          'You can submit a new request from the portal.',
        ],
      ];
    case 'requestFailed':
      return requestFailed(v);
    case 'adminNewEscalation':
      return adminEscalation(v);
    case 'adminAccessRefused':
      return adminAccessRefused(v);
    case 'adminAccessLeftOut':
      return adminAccessLeftOut(v);
    case 'adminRequestHeld':
      return adminRequestHeld(v);
    case 'removedSubscription':
      return [
        'Your Gemini Code Assist license was not renewed: you are in the waiting list',
        [
          'The new subscription has fewer seats than the previous one; the seats went to the licenses reserved by an administrator first, then to the most recent users.',
          `You are #${v.queuePosition ?? '?'} in the waiting list.`,
        ],
      ];
    default:
      throw new Error(`unknown event ${String(event)}`);
  }
}

/** Subject and text of a notification; an empty guide link = no footer link. */
export function renderNotification(
  event: GcaEvent,
  vars: NotificationVars,
  links: { userGuide: string; adminGuide?: string },
): { subject: string; text: string } {
  const [subject, lines] = vars.licenseEndedAt
    ? ended(event, vars)
    : (vars.renewal && renewal(event, vars)) || body(event, vars);
  if (vars.lastAlert)
    lines.push(
      GROUPED_EVENTS.includes(event)
        ? 'This is the last e-mail of this kind in this hour: the next ones wait and leave together in one e-mail.'
        : 'This is the last alert of this kind in this hour: further ones are not e-mailed until the rate drops. Look for the others in the license manager.',
    );
  const [label, url] = !vars.toAdmin
    ? ['User guide', links.userGuide.trim()]
    : ['Administrator guide', (links.adminGuide ?? '').trim()];
  const text = [`Hello,`, '', ...lines.filter(l => l !== ''), '']
    .concat(url !== '' ? ['--', `${label}: ${url}`] : [])
    .join('\n');
  return { subject, text };
}
