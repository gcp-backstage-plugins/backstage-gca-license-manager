/**
 * Extension points of the GCA license manager backend (spec §8, ADR 0001). An adopter's company-specific directory,
 * eligibility rule, credentials, usage source, notification channel, approval hook or external grants source is a
 * small backend module that uses one of them, never a fork.
 *
 * @packageDocumentation
 */
import { createExtensionPoint } from '@backstage/backend-plugin-api';
import type {
  DirectoryAccount,
  EligibilityDecision,
  ExternalGrant,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';

/** spec §8.1. @public */
export interface GcaDirectoryProvider {
  readonly id: string;
  /**
   * `null` when the account does not exist; throws on a technical error (timeout, 5xx). The status `INACTIVE` (any
   * case) says the person has left or is disabled: no administrator can then give them a license. Any other status
   * that is not allowed only refuses the automatic approval.
   */
  lookupUser(
    email: string,
    signal?: AbortSignal,
  ): Promise<DirectoryAccount | null>;
}

/** spec §8.2: evaluated after the built-in rules, by ascending `order`. @public */
export interface GcaEligibilityRule {
  readonly id: string;
  readonly order: number;
  evaluate(ctx: {
    email: string;
    account: DirectoryAccount | null;
    formAnswers: Record<string, unknown>;
    trainingCompleted: boolean;
  }): Promise<EligibilityDecision>;
}

/** spec §8.3. @public */
export interface GcaCredentialsProvider {
  readonly id: string;
  grantAccess(email: string, signal?: AbortSignal): Promise<void>;
  revokeAccess(email: string, signal?: AbortSignal): Promise<void>;
  listPrincipals(
    signal?: AbortSignal,
  ): Promise<Array<{ email: string; role: 'MEMBER' | 'MANAGER' | 'OWNER' }>>;
}

/** spec §8.4: secondary last-activity source, merged with `max(...)` by the purge rule. @public */
export interface GcaUsageProvider {
  readonly id: string;
  getLastUsageByUser(
    emails: string[],
    signal?: AbortSignal,
  ): Promise<Map<string, Date>>;
}

/** spec §8.5. @public */
export interface GcaNotification {
  event: string;
  to: string[];
  subject: string;
  text: string;
}

/** spec §8.5. @public */
export interface GcaNotificationProvider {
  readonly id: string;
  send(notification: GcaNotification, signal?: AbortSignal): Promise<void>;
}

/** spec §8.5: lifecycle callbacks, e.g. to mirror events into a ticketing system. @public */
export interface GcaApprovalHook {
  readonly id: string;
  onEscalated?(event: GcaLifecycleEvent): Promise<void>;
  onApproved?(event: GcaLifecycleEvent): Promise<void>;
  onRejected?(event: GcaLifecycleEvent): Promise<void>;
  onAssigned?(event: GcaLifecycleEvent): Promise<void>;
  onRevoked?(event: GcaLifecycleEvent): Promise<void>;
}

/** @public */
export interface GcaLifecycleEvent {
  requestId?: number;
  userEmail: string;
  actor: string;
  reason?: string;
  at: Date;
}

/**
 * Source of the rows of `external_grants` (fork-lessons-brief §1, ADR 0004 §1): the dates of licenses granted
 * outside the plugin, used by the back-port and the re-date. The built-in source is the bulk importer (LOT-004).
 * @public
 */
export interface GcaExternalGrantsSource {
  readonly id: string;
  listGrants(signal?: AbortSignal): Promise<ExternalGrant[]>;
}

/** @public */
export interface GcaDirectoryProviderExtensionPoint {
  setProvider(provider: GcaDirectoryProvider): void;
}
/** @public */
export interface GcaEligibilityRuleExtensionPoint {
  addRule(rule: GcaEligibilityRule): void;
}
/** @public */
export interface GcaCredentialsProviderExtensionPoint {
  setProvider(provider: GcaCredentialsProvider): void;
}
/** @public */
export interface GcaUsageProviderExtensionPoint {
  setProvider(provider: GcaUsageProvider): void;
}
/** @public */
export interface GcaNotificationProviderExtensionPoint {
  setProvider(provider: GcaNotificationProvider): void;
}
/** @public */
export interface GcaApprovalHookExtensionPoint {
  addHook(hook: GcaApprovalHook): void;
}
/** @public */
export interface GcaExternalGrantsSourceExtensionPoint {
  setSource(source: GcaExternalGrantsSource): void;
}

/** @public */
export const gcaDirectoryProviderExtensionPoint =
  createExtensionPoint<GcaDirectoryProviderExtensionPoint>({
    id: 'gca-license-manager.directory-provider',
  });
/** @public */
export const gcaEligibilityRuleExtensionPoint =
  createExtensionPoint<GcaEligibilityRuleExtensionPoint>({
    id: 'gca-license-manager.eligibility-rule',
  });
/** @public */
export const gcaCredentialsProviderExtensionPoint =
  createExtensionPoint<GcaCredentialsProviderExtensionPoint>({
    id: 'gca-license-manager.credentials-provider',
  });
/** @public */
export const gcaUsageProviderExtensionPoint =
  createExtensionPoint<GcaUsageProviderExtensionPoint>({
    id: 'gca-license-manager.usage-provider',
  });
/** @public */
export const gcaNotificationProviderExtensionPoint =
  createExtensionPoint<GcaNotificationProviderExtensionPoint>({
    id: 'gca-license-manager.notification-provider',
  });
/** @public */
export const gcaApprovalHookExtensionPoint =
  createExtensionPoint<GcaApprovalHookExtensionPoint>({
    id: 'gca-license-manager.approval-hook',
  });
/** @public */
export const gcaExternalGrantsSourceExtensionPoint =
  createExtensionPoint<GcaExternalGrantsSourceExtensionPoint>({
    id: 'gca-license-manager.external-grants-source',
  });
