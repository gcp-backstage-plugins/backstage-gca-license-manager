# IAM permissions

Every permission the GCA license manager needs, why, and on which resource. Least privilege; no key: the backend
uses Application Default Credentials (Workload Identity on GKE, the attached service account on Cloud Run). The
Terraform template that grants them is [`templates/terraform/main.tf`](../templates/terraform/main.tf). Public
contract: a new permission is added here and in the template in the same PR.

## Backend service account

| Permission                                                                    | Resource                                                                                                | Why                                                                                                                                                                                   | Source                                                                                                                                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing.accounts.get`                                                        | billing account                                                                                         | read the billing account the orders belong to (spec §7.1)                                                                                                                             | [Billing IAM permissions](https://cloud.google.com/billing/docs/how-to/billing-access)                                                                              |
| `consumerprocurement.orders.list`                                             | billing account                                                                                         | discover Gemini Code Assist orders, subscriptions history                                                                                                                             | [orders.list](https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest/v1/billingAccounts.orders/list)                                          |
| `consumerprocurement.orders.get`                                              | billing account                                                                                         | re-read one order (refresh of a known order)                                                                                                                                          | [orders.get](https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest/v1/billingAccounts.orders/get)                                            |
| `consumerprocurement.licensePools.get`                                        | billing account                                                                                         | pool counters (total, available), assignment protocol                                                                                                                                 | [getLicensePool](https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest/v1/billingAccounts.orders/getLicensePool)                             |
| `consumerprocurement.licensePools.assign`                                     | billing account                                                                                         | grant a named seat (skipped in shadow mode)                                                                                                                                           | [assign](https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest/v1/billingAccounts.orders.licensePool/assign)                                 |
| `consumerprocurement.licensePools.unassign`                                   | billing account                                                                                         | revoke a named seat (skipped in shadow mode)                                                                                                                                          | [unassign](https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest/v1/billingAccounts.orders.licensePool/unassign)                             |
| `consumerprocurement.licensePools.enumerateLicensedUsers`                     | billing account                                                                                         | licensed users, `assignTime`, `recentUsageTime` (reconciliation, idle purge)                                                                                                          | [enumerateLicensedUsers](https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest/v1/billingAccounts.orders.licensePool/enumerateLicensedUsers) |
| Group **MANAGER** membership (no IAM role)                                    | each target Cloud Identity group                                                                        | add, remove and list members (`credentials.mode: cloud-identity-groups`, through `gcp-core`; the list feeds the reconciliation of `subscription-refresh` and, kept a few minutes, the access state of *My License*); never a domain super-admin | [Cloud Identity Groups API](https://cloud.google.com/identity/docs/groups)                                                                                          |
| Right to list the members of a group (MEMBER, MANAGER or a group reader role) | each e-mail group of `gcaLicenseManager.roles.adminGroups` / `superAdminGroups` and their nested groups | read the administrators to e-mail (`groups.memberships.list`, through `gcp-core`); not needed for catalog group references                                                            | [memberships.list](https://cloud.google.com/identity/docs/reference/rest/v1/groups.memberships/list)                                                                |
| `serviceusage.services.use` on the quota project                              | `gcaLicenseManager.gcp.quotaProject` (optional)                                                         | bill the API quota to that project (`X-Goog-User-Project`)                                                                                                                            | [Quota project](https://cloud.google.com/docs/quotas/set-quota-project)                                                                                             |

The `consumerprocurement.*` permissions are granted through a custom role (custom roles are created on an
organization or a project, then bound on the billing account).

## Target groups (not the backend)

| Role                                      | Resource            | Why                                                                                                          |
| ----------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `roles/cloudaicompanion.user`             | each target project | use Gemini Code Assist ([Gemini Code Assist licenses](https://cloud.google.com/gemini/docs/manage-licenses)) |
| `roles/serviceusage.serviceUsageConsumer` | each target project | consume the API of the project (spec §7.3)                                                                   |

## Directory source (read only, not granted by the Terraform template)

| `gcpCore.directory.mode` | What the backend needs                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `google-workspace`       | a Workspace admin role with **Users > Read** only, on its service account, on every organizational unit; the Admin SDK API |
| `ldap`                   | a read-only bind account that sees every person; LDAPS (636) or StartTLS (389) from the backend to the server              |
| `http`                   | the token or OAuth2 client of your directory API, read only                                                                |
| `catalog`                | nothing more                                                                                                               |

Details and sources: gcp-core's
[IAM table](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/iam-permissions.md);
[HOW_TO_INTEGRATE.md](../HOW_TO_INTEGRATE.md#setting-up-a-directory-source).

## Verification

Every row above was read on its reference page on 2026-12-06 (`billing.accounts.get` and
`consumerprocurement.orders.get` appear on the Cloud Billing access page; each `consumerprocurement.*` method page names
its permission). Group management as a MANAGER instead of a domain role is the suite choice (SUITE.md §4):
confirm it with your Workspace or Cloud Identity administrators.
