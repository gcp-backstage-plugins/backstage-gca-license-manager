# Open-Source Backstage Plugin Specification: Gemini Code Assist (GCA) License Manager

> **Document Type:** Functional & Technical Specification (Outsourcing / RFP Ready)  
> **Target Ecosystem:** Backstage (New Backend System + React Frontend)  
> **Target License:** Apache License 2.0 (Open Source)  
> **Version:** 1.0  
> **Date:** 2026-12-02  

---

## 1. Executive Summary & Objectives

### 1.1 Purpose
This document specifies the design, architecture, functional requirements, extensibility contracts, and delivery expectations for an **open-source Backstage plugin suite** (`gca-license-manager`) that manages the end-to-end lifecycle of **Google Cloud Gemini Code Assist (GCA) Standard and Enterprise** named-user licenses.

Large organizations running thousands of GCA seats face recurring operational challenges:
- **Order rollovers:** In Google Cloud Commerce Consumer Procurement, changing seat counts or renewing a subscription creates a new Order ID with its own license pool; hardcoded order IDs cause immediate outages.
- **License-to-access gap:** Assigning a GCA license alone is insufficient; users also require IAM roles (`roles/cloudaicompanion.user` and `roles/serviceusage.serviceUsageConsumer`) on one or more target GCP projects (typically via Google Cloud Identity groups).
- **Pool exhaustion & fairness:** Without a deterministic waiting list, seat reservation accounting, and automated idle-seat reclamation, pools saturate quickly and generate high support ticket volumes.
- **Governance & auditability:** Organizations need automated eligibility checks against an enterprise directory (e.g., employee status, contractor/external handling, job/department allowlists), structured exception approvals, continuous drift reconciliation against Google, and reliable FinOps/BI reporting.

### 1.2 Three Core Functional Pillars
The Backstage plugin MUST deliver three tightly integrated experiences within the Internal Developer Portal (IDP):

1. **End-User Self-Service UI:** Guided license request wizard, real-time directory eligibility check, exception escalation, waiting-list visibility with queue position, active license dashboard ("My License"), self-service renewal, and historical license records.
2. **Admin Operations UI:** Escalation/approval queue, waiting-list & recovery-buffer management, direct grants / admin reservations / atomic license transfers, eligibility allowlist administration, Google-vs-database deviation resolution (including back-porting externally assigned seats), notifications journal, link/template registry, and an append-only audit log.
3. **Admin BI / KPI / Reporting (Observability) UI:** Embedded business and technical analytics computed directly from timestamped operational events (daily seat flows, period waterfall, queue/buffer/deviation trends, external/contractor ratio, consumption by organizational dimension, cost attribution, full searchable/filterable inventory with safe bulk actions, API latency/availability/timeout telemetry, and scheduled job health).

### 1.3 Core Engineering Principles
1. **Google is the source of truth for active seats; PostgreSQL is the source of truth for intent, dates, and history.** The plugin continuously reconciles both and never assumes they match.
2. **Event-driven & timestamp-recomputed analytics:** Every state transition is persisted with actor, timestamp, and reason. Historical charts are recomputed from timestamps so a missed background run never creates gaps.
3. **Configuration & extension points, never forks:** Enterprise-specific rules (directory APIs, eligibility attribute names, form questions, email templates, target IAM groups, ITSM hooks) are injected via `app-config.yaml` and Backstage New Backend System extension points.
4. **Idempotent, crash-safe automation:** All background jobs use PostgreSQL advisory locks, safe batch caps, and a dedicated recovery buffer for transient Google API timeouts.
5. **Zero-trust & least privilege:** No static GCP service account keys (Workload Identity Federation / Application Default Credentials only), no end-user PII in application logs, and strict RBAC via the Backstage Permission Framework.

---

## 2. Scope Boundary: Open-Source Core vs. Enterprise-Specific Extensions

To ensure the plugin remains genuinely reusable by the open-source Backstage community while integrating seamlessly into complex enterprise environments, responsibilities are strictly partitioned between the **OSS Core** (in scope for this development) and **Enterprise-Specific Internal Extensions** (out of scope for OSS, implemented by adopting organizations via documented extension points and configuration).

### 2.1 Decision Matrix

| Capability | Placement | Rationale & Integration Mechanism |
| :--- | :---: | :--- |
| **End-User Self-Service UI** (9-step wizard, My License, queue, history) | **OSS Core** | Universal workflow; form questions, durations, labels, and policy links are driven by `app-config.yaml`. |
| **Admin Operations UI** (approvals, queue, buffer, reservations, transfers, allowlist, deviations, audit) | **OSS Core** | Core operational control plane needed by every enterprise running GCA at scale. |
| **Admin BI / KPI / Reporting UI** (flows, waterfall, consumption, inventory, technical telemetry) | **OSS Core** | Embedded charts & CSV exports remove the need for external BI tools out of the box. |
| **GCP Consumer Procurement Engine** (order discovery, rollover, assign/unassign, seat accounting, shadow mode) | **OSS Core** | Standard Google Cloud API behavior identical across all GCP customers. |
| **Target Credentials Provisioning** (Cloud Identity Group add/remove + bidirectional reconciliation) | **OSS Core** | Standard GCP/Cloud Identity pattern for granting `cloudaicompanion.user` + `serviceUsageConsumer` on target projects. Exposed via `GcaCredentialsProvider` for extensibility. |
| **Eligibility Engine & Configurable Allowlist** (ordered rules, external/contractor rule, admin-managed code allowlist) | **OSS Core** | Generic rule engine where attribute names (e.g., `jobCode`, `departmentCode`, `costCenter`), display labels, regex patterns, and external suffixes are configurable. |
| **Standard Directory Adapters** (Backstage Catalog `User` entity, generic single-call HTTP REST/JSON with JSONPath mapping, Simulator) | **OSS Core** | Covers 80% of adopters out of the box without custom code. |
| **Standard Notification & Feedback Adapters** (SMTP, Log; GitHub/GitLab/Jira/Webhook) | **OSS Core** | Standard protocols and trackers configurable via `app-config.yaml`. |
| **Usage Metadata Enricher** (Procurement `recentUsageTime` + optional BigQuery metadata view adapter) | **OSS Core** | Standard GCP data sources; BigQuery adapter is opt-in via config. |
| **Generic Bulk Import CLI / API** (JSON/CSV import of historical grants & allowlist codes) | **OSS Core** | Enables clean onboarding from any legacy spreadsheet or script without embedding proprietary schemas. |
| **Proprietary Multi-Hop HR / API Gateway Connectors** (e.g., corporate HR API requiring multi-endpoint joins, custom OAuth token brokers, proprietary field normalization) | **Enterprise Internal** | Implemented by the adopting org as a lightweight Backstage backend module (`GcaDirectoryProvider`, ~100–200 LoC) without modifying OSS code. |
| **Legacy Tool Coexistence & Migration Bridges** (e.g., syncing with an existing Apps Script / Google Sheet, legacy double-run switches, legacy re-dating rules) | **Enterprise Internal** | Temporary, organization-specific migration scaffolding; kept in an internal module or standalone script and retired after cutover. |
| **Corporate LMS API Verification** (calling a proprietary LMS to verify e-learning completion instead of self-attestation) | **Enterprise Internal** | Implemented via optional `GcaEligibilityRule` extension point if hard LMS verification is required. |
| **Custom ITSM Workflow Synchronization** (e.g., bidirectional Jira Data Center / ServiceNow ticket state machine) | **Enterprise Internal** | Implemented via optional `GcaApprovalHook` / `GcaFeedbackProvider` extension points. |
| **Corporate Branding, Email Wording, Policy Links & Role Assignments** | **Configuration Only** | Injected via `app-config.yaml`, Backstage theming, Permission Framework policies, and the in-app Link/Template Registry. Zero custom code. |
| **Cloud Infrastructure-as-Code** (VPC, IAP/LB, Cloud SQL, Secret Manager, WIF, target project IAM bindings) | **Enterprise Internal** | Managed in the adopting organization's Backstage hosting infrastructure / Landing Zone IaC. |
| **Non-GCA Cloud Governance Modules** (CMDB, FinOps spend protection, API whitelisting) | **Out of Scope** | Separate Backstage plugins; must not be coupled to GCA license management. |

---

## 3. Architecture & Backstage Integration

### 3.1 Package Structure
The deliverable MUST follow standard Backstage community plugin conventions (monorepo workspace):

```text
plugins/
├── gca-license-manager-common/         # Shared TypeScript types, permission definitions, DTOs, constants
├── gca-license-manager/                # React Frontend plugin (User, Admin, Observability routes & components)
├── gca-license-manager-backend/        # New Backend System plugin (REST router, services, jobs, Knex migrations, built-in providers)
└── gca-license-manager-backend-module-bigquery-usage/  # (Optional) Separate module for BigQuery metadata usage enrichment
```

### 3.2 High-Level Architecture

```mermaid
flowchart LR
  subgraph Backstage["Backstage IDP"]
    FE["Frontend Plugin<br/>(User · Admin · Observability)"]
    BE["Backend Plugin<br/>(REST API · Domain Services · Scheduler)"]
    PERM["Permission Framework<br/>(RBAC)"]
    EXT["Extension Points<br/>(Directory · Credentials · Usage · Rules · Hooks)"]
    DB[("PostgreSQL<br/>(Backstage DatabaseService)")]
  end

  subgraph BuiltIn["Built-In OSS Providers"]
    CAT["Backstage Catalog<br/>/ Generic HTTP Dir"]
    SIM["Deterministic<br/>Simulator (Dev/CI)"]
    SMTP["SMTP / Log<br/>Mailer"]
    CIG["Cloud Identity<br/>Groups Provider"]
  end

  subgraph Enterprise["Enterprise Internal Modules (Optional)"]
    CUST_DIR["Custom HR / ED<br/>Directory Module"]
    CUST_ITSM["Custom ITSM / LMS<br/>Hooks"]
  end

  subgraph GCP["Google Cloud Platform"]
    PROC["Cloud Commerce<br/>Consumer Procurement API"]
    IDG["Cloud Identity<br/>Groups API"]
    BQ["BigQuery Usage<br/>Metadata View (Opt-in)"]
  end

  FE -->|HTTPS + Backstage Token| BE
  BE --- PERM
  BE --- DB
  BE --- EXT
  EXT --- BuiltIn
  EXT -.-> Enterprise
  BE -->|ADC / WIF| PROC
  CIG -->|ADC / WIF| IDG
  BE -.->|Read-Only Opt-in| BQ
```

### 3.3 Backstage New Backend System Compliance
- The backend plugin MUST be built exclusively with the **Backstage New Backend System** (`@backstage/backend-plugin-api`: `createBackendPlugin`, `createBackendModule`, `createExtensionPoint`).
- Core services used:
  - `coreServices.httpRouter` (REST API with Backstage auth middleware)
  - `coreServices.httpAuth` & `coreServices.userInfo` (authenticated user identity & email resolution)
  - `coreServices.permissions` & `coreServices.permissionsRegistry` (fine-grained RBAC)
  - `coreServices.database` (PostgreSQL via Knex, migrations executed automatically on startup)
  - `coreServices.scheduler` (distributed cron execution, reinforced by PostgreSQL advisory locks)
  - `coreServices.rootConfig` (typed Zod/JSON-schema validated `app-config.yaml`)
  - `coreServices.logger` (structured JSON logging, PII-redacted)
  - `coreServices.lifecycle` (graceful shutdown of in-flight workers)

### 3.4 Authentication & Role-Based Access Control (RBAC)
User identity is provided by Backstage authentication (e.g., Google OAuth / OIDC / IAP proxy). The user's **lowercased email address** is the canonical license key.

The plugin MUST define granular permissions in `gca-license-manager-common` using `@backstage/plugin-permission-common`:

| Role Profile (Recommended Mapping) | Permissions | Capabilities |
| :--- | :--- | :--- |
| **End User** (all authenticated users) | `gca.license.self.read`<br/>`gca.license.self.request` | View pool counter, view own license/history, submit/renew/escalate/withdraw own request, leave waiting list, submit feedback. |
| **License Admin** | `gca.admin.approvals.manage`<br/>`gca.admin.queue.manage`<br/>`gca.admin.licenses.manage`<br/>`gca.admin.allowlist.manage`<br/>`gca.admin.deviations.manage`<br/>`gca.admin.notifications.read`<br/>`gca.admin.audit.read`<br/>`gca.observability.read` | Full Admin UI (approve/reject, direct assign/reserve, transfer, revoke, bulk remove, allowlist CRUD, back-port/resolve deviations, export CSV) + full Observability/BI UI. |
| **Super Admin / Platform Operator** | `gca.superadmin.jobs.trigger`<br/>`gca.superadmin.subscriptions.refresh`<br/>`gca.superadmin.links.manage`<br/>`gca.superadmin.import.execute` | All Admin rights + force subscription refresh, trigger any scheduled job on demand (`Run now`), manage in-app Link Registry, run bulk import, access dev simulation controls. |

---

## 4. Functional Specification — Pillar 1: End-User Self-Service UI

### 4.1 Layout & Navigation
- **Plugin Route:** `/gca-licenses` (configurable sidebar entry).
- **Persistent Header Bar:**
  - Navigation tabs: *My License* (all users), *Admin* (admins), *Observability & BI* (admins), optional *Help* / *Feedback* actions.
  - **Live Pool Availability Badge:** `Assigned / Total` seats (sourced from cached Google Consumer Procurement counters), visible to all users.

### 4.2 Two-Pane Guided Request Experience
- **Left Pane (Progress Tracker):** Vertical 9-step progress indicator with live state badges (green = completed, blue = waiting, orange = buffered/retrying, red = failed/blocked, grey = skipped/not applicable).
- **Center Pane (Contextual Workspace):** Displays the active step or current user state.

| Step | Label | Completion Condition | Failure / Alternate States |
| :-: | :--- | :--- | :--- |
| **1** | Identity | User confirms SSO identity (`email`, display name, optional avatar) | — |
| **2** | Training / Policy Attestation | User confirms completion of required training (optional/configurable via `app-config.yaml`) | **Red (Blocked):** displays configured training URL; blocks progression |
| **3** | License Duration | User selects from configured durations (e.g., `7d`, `1M`, `3M`, `6M`, `1Y`) | — |
| **4** | Usage Details | All dynamic form fields (from `app-config.yaml`) pass validation; progressive reveal | — |
| **5** | Directory & Eligibility Check | `POST /requests/directory-check`: account active + passes all eligibility rules (e.g., internal account + allowlisted code) | **Red (Functional KO):** shows exact reason + *Escalate* or *Withdraw*<br/>**Orange (Technical KO):** stops process (*"Directory unavailable, retry shortly"*); **never buffered** |
| **6** | Admin Validation | Escalated request approved by an Admin | **Grey:** skipped if auto-approved<br/>**Blue:** pending admin review<br/>**Red:** rejected with reason |
| **7** | Project access | User added to configured IAM/Cloud Identity group(s) | **Orange:** Google timeout → buffered (seat reserved) |
| **8** | License Assignment | License assigned in active Google Consumer Procurement pool | **Blue:** pool exhausted → waiting list<br/>**Orange:** Google timeout → buffered (seat reserved) |
| **9** | Confirmation Notification | Confirmation email/notification dispatched | **Orange:** delivery failed, or no reachable recipient (`UNREACHABLE`, administrators alerted) → retried automatically by buffer job |

### 4.3 Center-Frame User States
When a user opens *My License*, the backend resolves their exact state:

| State | Trigger Condition | UI Content & Available Actions |
| :--- | :--- | :--- |
| **Active** | User holds an active license in Google / DB | Start date, Planned end date (+ relative countdown), Last recorded usage, Projected idle-removal date (unless admin-reserved), Target credentials health check (Seat + Group status), IDE setup instructions & configured usage policy links, **Renew** button (enabled within configurable window, e.g., 30 days before expiry). |
| **Buffered** | Pending `buffer_entries` record | Buffering timestamp, failing stage (`CREDENTIALS` / `LICENSE`), retry count, priority position, *"Priority assignment in progress — check back in ~10 minutes"*. |
| **Pending Admin** | Escalated request awaiting review | Read-only summary of submitted form & escalation justification, requester's historical request/rejection counts, list of contactable admins (excluding super-admins), previous rejections if any. |
| **Rejected** | Most recent request was rejected | Paginated table of past rejections (date, escalation input, admin, mandatory rejection reason) + *"Submit a new request"* button (pre-fills previous answers). |
| **Waiting List** | Eligible/approved request queued due to empty pool | *"Pool exhausted"* banner, request date, queue entry date, **live position `#X of N`**, estimated wait, **Leave Waiting List** button. |
| **Directory KO** | Eligibility check failed functionally | Specific reason code & human-readable explanation (e.g., external account, code not in allowlist, inactive account, unknown account) + **Escalate** (opens justification form: org unit, project, mandatory reason 10–1,000 chars) or **Withdraw**. |
| **New Request** | No active license or open request | If `availableSeats - reservedSeats <= 0`: prominent warning banner (*"Pool exhausted — your request will join the waiting list at position #X"*), followed by the 9-step wizard. |

Whenever the user has no active license, a **Previous Licenses** table displays their historical grants (start, end, duration, end reason: *Unused*, *Expired*, *Admin removal*, *Removed outside portal*, *Subscription ended*).

### 4.4 Request State Machine

```mermaid
stateDiagram-v2
  [*] --> DRAFT: Directory check
  DRAFT --> DIRECTORY_KO: Functional KO (ineligible / external / unknown)
  DRAFT --> DRAFT: Directory technical error (stop, no buffer)
  DIRECTORY_KO --> PENDING_ADMIN: User escalates (reason required)
  DIRECTORY_KO --> ABANDONED: User withdraws
  PENDING_ADMIN --> REJECTED: Admin rejects (reason required)
  PENDING_ADMIN --> EXPIRED: SLA timeout elapsed
  PENDING_ADMIN --> ASSIGNED: Admin approves (seat available)
  PENDING_ADMIN --> QUEUED: Admin approves (pool full)
  DRAFT --> ASSIGNED: Submit (seat available)
  DRAFT --> QUEUED: Submit (pool full)
  DRAFT --> BUFFERED: Google timeout (steps 7-8)
  QUEUED --> ASSIGNED: Seat freed & served
  QUEUED --> ABANDONED: User leaves / Admin removes / Queue TTL
  BUFFERED --> ASSIGNED: Retry succeeds
  BUFFERED --> QUEUED: Retry finds pool full
  BUFFERED --> FAILED: Max attempts (30) / permanent 4xx
  DRAFT --> FAILED: Permanent 4xx
  ASSIGNED --> [*]
  REJECTED --> [*]
  EXPIRED --> [*]
  FAILED --> [*]
  ABANDONED --> [*]
```

**Key Invariant:** A user may have **at most one open request** (`DRAFT`, `DIRECTORY_KO`, `PENDING_ADMIN`, `QUEUED`, `BUFFERED`) at any time (enforced via PostgreSQL partial unique index). Re-submitting while an open request exists updates it rather than duplicating demand metrics.

### 4.5 Fulfilment Pipeline & Seat Accounting
- **UX Budget:** `10s` synchronous timeout when the user is waiting; `5s` for directory lookups; `30s` per outbound call inside background jobs.
- **Seat Reservation Accounting:**
  ```text
  effectiveAvailable = google.availableLicenseCount - count(inFlightOrBufferedReservations)
  ```
  - Seat reservations are acquired under a short PostgreSQL advisory lock.
  - Non-buffered reservations older than 15 minutes are automatically ignored (crash safety).
  - Buffered requests **retain their seat reservation** so retries take priority over the waiting list.
- **Priority Queue Ordering:** `priority DESC, enqueued_at ASC, id ASC`:
  - `10` = Displaced during a smaller subscription rollover
  - `5` = Demoted from recovery buffer
  - `0` = Standard request / approved escalation
- **Idempotent Retry:** Before retrying `licensePool:assign`, the worker checks if the user is already licensed in Google (handles the case where Google succeeded after a client timeout).

---

## 5. Functional Specification — Pillar 2: Admin Operations UI

All admin tables MUST support server-side pagination, click-to-sort columns, multi-facet filtering, and **audited CSV export** (exporting all matching rows across pages, configurable delimiter `;` or `,`, remembered in browser storage).

### 5.1 Approvals Queue
- Lists all `PENDING_ADMIN` escalated requests.
- **Filters:** Search (email), source (`portal` / `imported`), directory outcome, account type (`internal` / `external`), organizational facets (business unit, division, site), requested duration, escalation date range.
- **Detail Drawer:** Displays directory snapshot, user's escalation justification, form answers, and prior request/rejection history.
- **Actions:**
  - **Approve:** Optionally override duration; immediately triggers fulfilment pipeline (assigns seat or places in waiting list).
  - **Reject:** Mandatory rejection reason (persisted in user's history and sent via notification).
- **Auto-Expiry:** Escalations unanswered after a configurable SLA (default `15 days`) automatically expire (`EXPIRED`) with notification to the requester.

### 5.2 Waiting List Management
- Displays current queue ordered by priority and enqueue time (`position`, `user`, `priority class`, `waiting since`, `source`).
- **Action:** Remove entry (with mandatory reason, audited, notifies user).

### 5.3 Recovery Buffer Management
- Displays `PENDING` and `ABANDONED` (`FAILED`) buffer entries: `user`, `stage` (`CREDENTIALS` / `LICENSE` / `NOTIFICATION`), `attempts / max`, `last error`, `created_at`.
- **Actions:** **Retry Now** (single entry), **Dismiss / Abandon** (with reason, releases seat reservation).

### 5.4 Direct Assign, Admin Reservations & Atomic Transfers
- **Direct Assign / Reserve:** Admin specifies `email`, `duration`, mandatory `reason`, and optional `ticketRef` (e.g., ITSM ticket ID).
  - Creates a license flagged **`is_admin_reserved = true`** (recording `assigned_by`).
  - If the user already holds a license, upgrades it to an admin reservation and extends `expires_at` to `max(current_expires_at, now + duration)` (never shortens) with a `license_reserved` notification.
  - **Admin Reservation Guarantees:**
    1. Exempt from automated idle-seat reclamation (expires only on `expires_at` or manual admin removal).
    2. Exempt from monthly directory re-checks (clears any existing ineligibility flag).
    3. Prioritized first during a smaller subscription rollover.
- **Atomic License Transfer (User A → User B):**
  - Reserves a seat for B *before* revoking A (prevents the waiting list from stealing the freed seat).
  - Ends A's license with `ADMIN_REMOVAL` (revoking credentials) and grants B an admin-reserved license.

### 5.5 Eligibility Allowlist Management
- Admin CRUD interface for managing allowlisted eligibility codes (e.g., job family codes, department codes, or cost centers — label and validation regex configured in `app-config.yaml`).
- **Features:**
  - Bulk add (paste comma-, space-, or newline-separated codes with descriptions).
  - Shows live count of active licenses per code.
  - Deleting a code does **not** immediately revoke existing licenses; affected holders are flagged `INELIGIBLE` on the next directory re-check for admin review.
  - Every mutation is recorded in `audit_log`.

### 5.6 Deviations & Back-Port Resolution
Google is the source of truth for seats. Every reconciliation run (`subscription-refresh`) compares Google's active pool against PostgreSQL and opens/closes deviations:
- **`GOOGLE_ONLY` (in Google, unknown to plugin):**
  - **Back-Port (single or batch up to 200):** Looks up user in Directory (if directory has a technical error, aborts back-port so deviation remains open). Adopts seat into PostgreSQL with `source = RECONCILED`, preserves Google's `assignTime` and `recentUsageTime` (idle rule applies immediately), sets expiry to default duration (or imported grant end date if available), flags `INELIGIBLE` if directory rules fail, adds user to target credentials group, sends **no email** to user.
  - **Remove from Google:** Unassigns seat from Google and removes from credentials group.
- **`DB_ONLY` (active in plugin, absent from Google):**
  - **Close Record:** Closes DB assignment with `EXTERNAL_REMOVAL` and removes from credentials group.
  - **Re-assign in Google:** Attempts to re-assign the seat in Google.
- **Self-Healed:** Automatically closed when Google and DB converge.

### 5.7 Notifications Journal & Link Registry
- **Notifications Journal:** Searchable log of every notification attempt (`event`, `recipient`, `subject`, `status`: `SENT` / `FAILED` / `DISABLED` / `SHADOW_SKIPPED` / `UNREACHABLE`, error details, preview body). `UNREACHABLE`: live mode, nobody could be reached; not counted as told, administrators alerted (`docs/DECISIONS.md` › `notifications.unreachable-recipient`).
- **Email Template Preview:** Read-only preview of rendered templates for each lifecycle event.
- **Link Registry (Super Admin):** Manage HTTPS URLs displayed in UI and emails (`user_guide`, `admin_guide`, `training`, `ai_usage_policy`, `ide_setup_guide`, `support`, `help`), seeded from `app-config.yaml` and overridable at runtime without redeploy.

### 5.8 Audit Log & Administrators View
- **Audit Log:** Append-only, filterable log of every admin and system mutation (`timestamp`, `actor`, `action`, `target_user`, `reason`, `ticket_ref`, `metadata_json`).
- **Administrators Overview:** Displays configured Admins and Super Admins with live directory health status (*Active*, *Inactive*, *Not Found*, *Directory Unavailable*).

---

## 6. Functional Specification — Pillar 3: Admin BI, KPI & Reporting (Observability)

All charts and tables live directly inside the Backstage plugin's *Observability & BI* tab (no external BI stack required), with a global **Period Selector (`14` / `30` / `90` days)** and **CSV Export** on every table.

### 6.1 Business KPIs
| KPI / Visualization | Definition & Behavior |
| :--- | :--- |
| **Active Subscription Card** | Order ID, readable display name, start/end dates, auto-renewal flag, total/assigned/free seats, last synced timestamp. |
| **Daily Flows (Diverging Bar + Line)** | Per day: `+ Auto Assigned`, `+ Admin Assigned`, `+ Back-Ported` vs. `- Unused`, `- Expired`, `- Admin Removed`, `- Other`; overlaid dashed line = **Free Seats** at end of day. |
| **Period Waterfall** | `Start Assigned` → net additions/removals by category → `End Assigned` → `Free Seat Gap` up to pool capacity. |
| **Queue Depth Trend** | Daily end-of-day waiting list count. |
| **Recovery Buffer Trend** | Tile + daily depth of pending buffer entries (`0` in nominal operation). |
| **Deviations & Back-Ports Trend** | Daily stacked open deviations (`GOOGLE_ONLY` vs. `DB_ONLY`) + daily back-ported count line. |
| **External / Contractor Ratio** | Active seats held by external accounts: count and `% of active pool`. |
| **Directory Governance Tiles** | Active licenses flagged `CHANGED` (org/code drift), `INELIGIBLE` (no longer auto-approvable), `ERROR` (re-check failed), and `Never Checked`. |
| **Consumption Breakdown** | Interactive table grouping active seats by **Business Unit / Division**, **Eligibility Code**, **Site**, or **Country**: seat count, `% share`, `unused >= N days`, `external count`, `estimated monthly cost` (when optional `unitPricePerSeat` is configured), and flag for codes outside allowlist. Clicking any row opens the **Inventory** pre-filtered to that slice. |

### 6.2 Full License Inventory & Safe Bulk Actions
- Server-side paginated table (200 rows/page, newest first) with email search and filter chips:
  - `Site`, `Business Unit`, `Eligibility Code`, `Source` (`AUTO` / `ADMIN` / `RECONCILED`), `Reserved by Admin`, `Account Type` (`Internal` / `External`), `Directory Check` (`OK` / `CHANGED` / `INELIGIBLE` / `ERROR` / `NEVER`), `Unused >= 7 / 14 / 30 days`, `Expiring within 7 / 30 days`.
- **Bulk Actions:**
  - **Re-check Directory Now** (selected rows).
  - **Accept Directory Changes** (updates reference attributes and clears `CHANGED` badge).
  - **Remove Selected** (current page) and **Remove All Matching** (across all pages — requires confirmation preview with mandatory reason; **aborts safely if the matching count changed** between preview and execution).

### 6.3 Technical & Operational KPIs (10-Day Retention)
| KPI | Source & Purpose |
| :--- | :--- |
| **Directory Load & Availability** | Daily calls split by origin (`UX`, `JOB`, `ADMIN`) + availability `%` (`answered / total`). |
| **Directory Errors by Type** | Stacked bars: `TIMEOUT`, `HTTP_5XX`, `HTTP_4XX`, `NETWORK`, `RATE_LIMITED`, `NOT_FOUND`. |
| **API Latency (p50 / p95)** | Separate charts for Directory lookup, Google Credentials grant, and Google License assign. |
| **Timeouts by Origin** | Daily timeouts split by `UX` (user waiting) vs. `JOB` (background retry) vs. `ADMIN`. |
| **Cache Effectiveness** | Daily page views vs. outbound Google `getPool` / `enumerateLicensedUsers` calls. |
| **Scheduled Jobs Panel** | Table of all background jobs: schedule, last run, trigger (`SCHEDULED` / `MANUAL`), status, duration, summary metrics. Super Admins have a **Run Now** button per job and **Force Subscription Refresh**. |

---

## 7. Google Cloud & Lifecycle Automation Engine

### 7.1 Cloud Commerce Consumer Procurement API (`v1`)
The backend integrates with `cloudcommerceconsumerprocurement.googleapis.com` using Google Application Default Credentials (Workload Identity Federation / attached service account — **no static JSON keys**):

- `GET /v1/billingAccounts/{ba}/orders` — Discover GCA orders automatically (matched via configurable regex `orderMatchPattern` on offer/display name, or explicit `orderIds`).
- `GET /v1/billingAccounts/{ba}/orders/{order}/licensePool` — Read `totalLicenseCount`, `availableLicenseCount`, and validate `licenseAssignmentProtocol == MANUAL`.
- `POST .../licensePool:assign` / `POST .../licensePool:unassign` — Grant or revoke named seats.
- `GET .../licensePool:enumerateLicensedUsers` — Paginated list of `username`, `assignTime`, `recentUsageTime`.
- **Quota Project Header:** Support `X-Goog-User-Project` via `quotaProject` config.
- **Required Least-Privilege Custom Role on Billing Account:**
  `billing.accounts.get`, `consumerprocurement.orders.get`, `consumerprocurement.orders.list`, `consumerprocurement.licensePools.get`, `consumerprocurement.licensePools.assign`, `consumerprocurement.licensePools.unassign`, `consumerprocurement.licensePools.enumerateLicensedUsers`.

### 7.2 Automatic Subscription Rollover & Migration
When `subscription-refresh` detects a newer active GCA order (or the current order becomes inactive):
1. Records the new subscription and links `replaced_by` on the previous order.
2. Migrates all active licenses to the new pool, preserving original `assigned_at` and `expires_at` in PostgreSQL (`migrated_at` resets the idle counter because Google's `recentUsageTime` does not survive an order switch).
3. **Shrinking Pool Handling:** If the new pool has fewer seats than active holders:
   - Pauses normal grants and raises an admin alert.
   - Keeps **admin-reserved** licenses first (oldest first), then remaining holders ordered by **most recent usage** (never-used last).
   - Displaced holders are automatically placed at the head of the waiting list (`priority = 10`) and notified with their queue position.

### 7.3 Target Credentials Provisioning (IAM Bundle Groups)
To use GCA on one or more target GCP projects, users require `roles/cloudaicompanion.user` and `roles/serviceusage.serviceUsageConsumer`.
- **Recommended Pattern (`mode: cloud-identity-groups`):** Organizations bind those IAM roles once via IaC to one or more Google Cloud Identity groups. The plugin manages group memberships synchronously during grant/revocation via `cloudidentity.googleapis.com` (`groups.lookup`, `memberships.create`, `memberships.lookup`, `memberships.delete`, `memberships.list`).
- **Multi-Group Support:** Support configuring one default group or multiple target groups (e.g., per environment or project tier).
- **Bidirectional Safety-Net Reconciliation (`subscription-refresh`):**
  - Removes group members who have neither an active DB license, nor a Google license, nor an in-flight seat reservation.
  - Restores licensed users missing from the group.
  - **Safety Guards:** Never removes group `OWNER` or `MANAGER` principals; caps mutations at `200` per run (configurable); leaves `GOOGLE_ONLY` deviations untouched until resolved by an admin.
- **Alternative Mode (`mode: none`):** Disables credential provisioning for organizations that grant IAM roles domain-wide.

### 7.4 Scheduled Jobs & Read-Only Shadow Mode
All jobs run via Backstage's `SchedulerService`, acquire a dedicated PostgreSQL advisory lock (preventing overlap across replicas or manual triggers), and record execution telemetry in `job_runs`:

| Job | Default Schedule | Responsibility |
| :--- | :---: | :--- |
| `buffer-retry` | Every 7 min | Retries pending buffer entries (`CREDENTIALS` → `LICENSE` → `NOTIFICATION`); abandons after `maxAttempts` (default 30). |
| `queue` | Every 7 min (offset) | Serves waiting list by priority/FIFO up to 50 users/run. Also invoked immediately after any seat release. |
| `subscription-refresh` | Every 3 hours | Discovers orders, executes rollover migration, syncs `recentUsageTime` (plus optional `GcaUsageProvider`), computes deviations, reconciles target credential groups, records daily pool snapshot. |
| `purge` | Hourly | Sends expiry reminders (configurable, e.g., `30d` & `7d` before `expires_at`; none for a window already open at assignment, nor again after a renewal that keeps the license inside the window of the reminder sent), sends idle warnings (e.g., day `5`), revokes expired (`EXPIRED`) and idle (`UNUSED`) licenses (excluding admin reservations from idle reclaim), notifies users, triggers `queue`. |
| `directory-recheck` | Nightly | Re-checks active non-reserved licenses on their monthly assignment anniversary (with catch-up if missed >35d, skip first 20d, configurable `maxPerRun` & `concurrency`). Flags `CHANGED` / `INELIGIBLE` / `ERROR` (non-destructive by default; optional configurable auto-revoke for confirmed leavers). |
| `housekeeping` | Daily | Enforces data retention: purges `api_calls` (>10d), `job_runs` (>30d), `notifications` (>90d) — all configurable. |

- **Read-Only Shadow Mode (`readOnlyShadow: true`):** Runs all read operations, reconciliation, and KPI calculations while logging and skipping all write calls to Google (license assign/unassign, group add/remove) and outbound emails. Essential for zero-risk coexistence during migration from a legacy tool.

---

## 8. Extensibility & Pluggable Contracts (TypeScript Extension Points)

To guarantee zero-fork enterprise integration, the backend plugin MUST export the following Backstage extension points from `plugin-gca-license-manager-backend`:

### 8.1 `gcaDirectoryProviderExtensionPoint`
```ts
export interface DirectoryAccount {
  email: string;
  status: string;                // e.g. "ACTIVE", "OK", "INACTIVE"
  isExternal?: boolean;          // Optional explicit external/contractor flag
  eligibilityCode?: string;      // e.g. job code / cost center / department code
  businessUnit?: string;
  division?: string;
  site?: string;
  country?: string;
  jobTitle?: string;
  managerName?: string;
  costCenter?: string;
  rawAttributes?: Record<string, unknown>;
}

export interface GcaDirectoryProvider {
  readonly id: string;
  lookupUser(email: string, signal?: AbortSignal): Promise<DirectoryAccount | null>;
}
```
**Built-in OSS implementations required:**
1. `catalog`: Reads Backstage Catalog `User` entities and maps configurable annotations/spec fields.
2. `http`: Configurable REST/JSON client supporting `{email}` path or query parameter, `bearer` / `header` / `oauth2-client-credentials` authentication, timeout, and dotted JSONPath field mapping.
3. `simulated`: Deterministic in-memory simulator for local dev and CI.

### 8.2 `gcaEligibilityRuleExtensionPoint`
Allows organizations to register custom ordered eligibility checks (e.g., LMS API check, custom contractor rules) alongside the built-in rules (account status, external suffix/flag, allowlist code match, business unit allowlist, training attestation).

```ts
export interface EligibilityDecision {
  eligible: boolean;
  reasonCode?: string;           // e.g. "EXTERNAL_ACCOUNT", "CODE_NOT_ALLOWED", "TRAINING_MISSING"
  message?: string;
}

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
```

### 8.3 `gcaCredentialsProviderExtensionPoint`
```ts
export interface GcaCredentialsProvider {
  readonly id: string;
  grantAccess(email: string, signal?: AbortSignal): Promise<void>;
  revokeAccess(email: string, signal?: AbortSignal): Promise<void>;
  listPrincipals(signal?: AbortSignal): Promise<Array<{ email: string; role: 'MEMBER' | 'MANAGER' | 'OWNER' }>>;
}
```
**Built-in OSS implementations required:** `cloud-identity-groups` (1..N target groups), `none`, `simulated`.

### 8.4 `gcaUsageProviderExtensionPoint`
Optional secondary last-activity source (merged via `max(assignedAt, migratedAt, procurementRecentUsageTime, providerLastUsageTime)`):
```ts
export interface GcaUsageProvider {
  readonly id: string;
  getLastUsageByUser(emails: string[], signal?: AbortSignal): Promise<Map<string, Date>>;
}
```
**Built-in OSS implementation (optional module):** Read-only BigQuery metadata view reader (strictly metadata timestamps only; never reads prompts or responses).

### 8.5 `gcaNotificationProviderExtensionPoint` & `gcaApprovalHookExtensionPoint`
- `GcaNotificationProvider`: Dispatch lifecycle notifications (`smtp` and `log` built-in; extensible for Slack/Teams/Webhook).
- `GcaApprovalHook`: Optional lifecycle callbacks (`onEscalated`, `onApproved`, `onRejected`, `onAssigned`, `onRevoked`) enabling enterprises to mirror events into internal ITSM/ticketing systems without modifying core code.

---

## 9. Data Model & REST API Contract

### 9.1 PostgreSQL Schema (Knex Migrations)
All tables live in the plugin's Backstage PostgreSQL database (`TIMESTAMPTZ` timestamps, lowercased emails):

| Table | Purpose & Key Constraints |
| :--- | :--- |
| `subscriptions` | Discovered GCP orders (`order_id` PK, `display_name`, `state`, `start_time`, `end_time`, `auto_renew`, `total_seats`, `is_current`, `replaced_by`). Partial unique index: at most one `is_current = true`. |
| `license_requests` | Form submissions, escalations, admin requests (`id`, `user_email`, `status`, `duration_code`, `form_answers_json`, `dir_snapshot_json`, `escalation_reason`, `decision_by`, `decision_reason`, `reserved_at`, `ticket_ref`). Partial unique index: at most one open request per `user_email`. |
| `license_assignments` | Active and historical grants (`id`, `user_email`, `subscription_id`, `request_id`, `source` [`AUTO`/`ADMIN`/`RECONCILED`], `is_admin_reserved`, `assigned_by`, `assigned_at`, `migrated_at`, `expires_at`, `last_usage_at`, `ended_at`, `end_reason`, `org_attributes_json`, `dir_checked_at`, `dir_check_result`, `dir_current_json`, `drift_fields`, `ineligible_reason`, `backported_at`). Partial unique index: at most one active assignment (`ended_at IS NULL`) per `user_email`. |
| `queue_entries` | Waiting list (`id`, `request_id`, `user_email`, `priority`, `enqueued_at`, `left_at`, `outcome`). Partial unique index: one active entry per user. |
| `buffer_entries` | Transient Google/notification retry queue (`id`, `request_id`, `user_email`, `stage`, `status`, `attempts`, `last_error`, `created_at`, `resolved_at`). |
| `deviations` | Reconciliation discrepancies (`id`, `user_email`, `subscription_id`, `kind` [`GOOGLE_ONLY`/`DB_ONLY`], `detected_at`, `resolved_at`, `resolution`). Partial unique index: one open deviation per `(user_email, subscription_id, kind)`. |
| `allowed_eligibility_codes` | Admin-managed allowlist (`code` PK, `description`, `added_by`, `added_at`). |
| `notifications` | Outbound notification journal (`id`, `event_type`, `recipient`, `subject`, `body_text`, `status`, `error`, `created_at`). |
| `links` | Runtime-editable link registry (`key` PK, `label`, `url`, `audience`, `updated_by`, `updated_at`). |
| `audit_log` | Append-only audit trail (`id`, `actor`, `action`, `target_user`, `reason`, `ticket_ref`, `details_json`, `created_at`). |
| `daily_stats` | Daily snapshots (`day` PK, `seats_total`, `seats_assigned`, `page_views`). |
| `api_calls` | Outbound call telemetry (`id`, `target`, `operation`, `origin` [`UX`/`JOB`/`ADMIN`], `duration_ms`, `outcome`, `created_at`). |
| `job_runs` | Background job execution history (`id`, `job_name`, `trigger`, `status`, `started_at`, `finished_at`, `summary_json`, `error`). |

### 9.2 Core REST API Endpoints (Mounted at `/api/gca-license-manager`)

| Scope | Method & Path | Description |
| :--- | :--- | :--- |
| **User** | `GET /me/status` | Returns pool counters, user's current state, active license, open request, and previous licenses. |
| **User** | `POST /requests/directory-check` | Validates form inputs, runs directory lookup + eligibility rules, creates/updates `DRAFT` or `DIRECTORY_KO`. |
| **User** | `POST /requests/:id/escalate` | Moves `DIRECTORY_KO` → `PENDING_ADMIN` with mandatory justification. |
| **User** | `POST /requests/:id/withdraw` | Cancels `DIRECTORY_KO` / `DRAFT` request. |
| **User** | `POST /requests/:id/submit` | Executes synchronous fulfilment pipeline (within UX budget) → `ASSIGNED`, `QUEUED`, or `BUFFERED`. |
| **User** | `POST /me/renew` | Renews an active license within the allowed renewal window. |
| **User** | `DELETE /me/queue` | Leaves the waiting list. |
| **Admin** | `GET /admin/approvals` (+ `.csv`) | Paginated, filtered approval queue. |
| **Admin** | `POST /admin/approvals/:id/approve` / `reject` | Approves (with optional duration override) or rejects (mandatory reason). |
| **Admin** | `GET /admin/queue` / `DELETE /admin/queue/:id` | List or remove waiting-list entries. |
| **Admin** | `GET /admin/buffer` / `POST /admin/buffer/:id/retry` | Inspect and retry buffered operations. |
| **Admin** | `POST /admin/licenses/assign` | Direct grant / admin reservation (with reason & optional ticketRef). |
| **Admin** | `POST /admin/licenses/transfer` | Atomic transfer from user A to user B. |
| **Admin** | `POST /admin/licenses/revoke` / `bulk-revoke` | Single or safe criteria-based mass removal (requires expected count match). |
| **Admin** | `POST /admin/licenses/recheck` / `accept-drift` | On-demand directory re-check or drift acceptance. |
| **Admin** | `GET/POST/DELETE /admin/allowlist` | CRUD + bulk add for eligibility codes. |
| **Admin** | `GET /admin/deviations` / `POST /admin/deviations/:id/resolve` | List open deviations; back-port, remove from Google, close record, or batch back-port. |
| **Admin** | `GET /admin/notifications` / `GET /admin/audit` | Notification journal and append-only audit log. |
| **Observability** | `GET /obs/business?days=30` | Business KPIs (flows, waterfall, queue, buffer, deviations, external ratio, consumption). |
| **Observability** | `GET /obs/inventory` (+ `.csv`) | Paginated, multi-facet filterable license inventory. |
| **Observability** | `GET /obs/technical?days=10` | Technical telemetry (directory/Google latency, availability, errors, timeouts, cache ratio). |
| **Observability** | `GET /obs/jobs` | Job run history and health status. |
| **Super Admin** | `POST /super/jobs/:name/run` | Trigger a scheduled job immediately. |
| **Super Admin** | `POST /super/subscriptions/refresh` | Force immediate order discovery and reconciliation. |
| **Super Admin** | `GET/PUT /super/links` | Manage Link Registry. |
| **Super Admin** | `POST /super/import` | Generic JSON/CSV bulk importer (dry-run supported) for historical grants & allowlist codes. |

---

## 10. Configuration Schema (`app-config.yaml`)

An adopting enterprise MUST be able to configure all business policies, labels, form questions, directory mappings, target groups, and links without modifying source code:

```yaml
gcaLicenseManager:
  gcp:
    billingAccountId: ${GCA_BILLING_ACCOUNT_ID}
    quotaProject: ${GCA_QUOTA_PROJECT}
    orderMatchPattern: "gemini.*code.*assist"   # Regex on offer/display name
    orderIds: []                                # Optional explicit allowlist
    readOnlyShadow: false                       # True = safe shadow mode (no writes to Google/mail)
    unitPricePerSeatMonthly: 19.00              # Optional, for BI cost attribution
    currency: USD

  credentials:
    mode: cloud-identity-groups                 # cloud-identity-groups | none | simulated
    groups:
      - email: gca-users@example.com            # Target group(s) bound to cloudaicompanion.user + serviceUsageConsumer
    reconcileMaxChangesPerRun: 200

  directory:
    mode: http                                  # catalog | http | simulated | custom (via extension point)
    timeoutMs: 5000
    http:
      baseUrl: https://directory.example.com/api
      lookupPath: /v1/employees/{email}
      auth:
        type: oauth2-client-credentials         # bearer | header | oauth2-client-credentials | none
        tokenUrl: https://directory.example.com/oauth/token
        clientId: ${DIRECTORY_CLIENT_ID}
        clientSecret: ${DIRECTORY_CLIENT_SECRET}
      fieldMapping:
        status: status
        eligibilityCode: org.jobFamilyCode
        businessUnit: org.businessUnit
        division: org.division
        site: location.site
        country: location.country
        jobTitle: position.title
        managerName: manager.fullName
        costCenter: finance.costCenter

  policy:
    durations:
      - { code: 7d, label: "7 days", days: 7 }
      - { code: 1M, label: "1 month", days: 30 }
      - { code: 3M, label: "3 months", days: 90 }
      - { code: 6M, label: "6 months", days: 180 }
      - { code: 1Y, label: "1 year", days: 365 }
    defaultDuration: 3M
    renewalWindowDays: 30
    unusedDays: 7
    idleWarningDays: 5
    expiryReminderDays: [30, 7]
    escalationTimeoutDays: 15
    bufferMaxAttempts: 30

    accounts:
      externalEmailSuffix: ".ext"               # External accounts never auto-approved

    eligibility:
      codeLabel: "Eligibility Code"             # Customizable UI label (e.g. "Job Code", "Position Code")
      codePattern: "^[A-Za-z0-9]{4,16}$"
      allowedAccountStatuses: ["OK", "Active"]
      allowedBusinessUnits: []                  # Empty = all business units allowed
      requireTrainingAttestation: true

    directoryRecheck:
      enabled: true
      maxPerRun: 2000
      concurrency: 4
      autoRevokeLeavers: false                  # Non-destructive flagging by default

    questions:
      - id: use_case
        label: "Main use case"
        type: select
        required: true
        options: ["Application development", "Infrastructure as code", "Data / ML", "Test automation", "Other"]
      - id: ide
        label: "Primary IDE"
        type: select
        required: true
        options: ["Visual Studio Code", "JetBrains IDE", "Other"]
      - id: project
        label: "Target project or product"
        type: text
        required: true
        maxLength: 120
      - id: justification
        label: "Business justification"
        type: textarea
        required: true
        minLength: 20
        maxLength: 1000

  notifications:
    mode: smtp                                  # smtp | log | custom
    from: gca-licenses@example.com
    smtp:
      host: smtp-relay.gmail.com
      port: 587
    events:
      requestEscalated: true
      requestApproved: true
      requestRejected: true
      licenseAssigned: true
      queued: true
      buffered: true
      idleWarning: true
      expiryReminder: true
      removedUnused: true
      removedExpired: true
      removedAdmin: true
      removedSubscription: true
      licenseReserved: true

  links:
    userGuide: "https://docs.example.com/gca/user-guide"
    training: "https://lms.example.com/courses/gca-101"
    ideSetupGuide: "https://developers.google.com/gemini-code-assist/docs/set-up-gemini"
    usagePolicy: "https://docs.example.com/ai-policy"
    help: "https://docs.example.com/gca/faq"
    support: ""
```

---

## 11. Non-Functional Requirements, Testing & Deliverables

### 11.1 Security & Privacy
- **Zero PII in logs:** Structured logs record user email/key and outcome codes only; never log full directory payloads or form justifications.
- **No static credentials:** All GCP API calls MUST use Application Default Credentials (WIF / attached service account). Secrets (SMTP, Directory OAuth) are injected solely via Backstage config environment variables.
- **Strict input validation:** Validate all API payloads (Zod), enforce HTTPS-only URLs in the Link Registry (rejecting `javascript:`, `http://`, and placeholder domains in production), and sanitize CSV exports against formula injection (`=`, `+`, `-`, `@` cell prefixing).
- **Concurrency safety:** All pool mutations, seat reservations, and scheduled jobs MUST be safe under multi-replica Backstage deployments via PostgreSQL transactions and advisory locks.

### 11.2 Local Development & Deterministic Simulator
To enable frictionless OSS development, demos, and automated E2E testing without a live GCP billing account, the plugin MUST include a deterministic simulator mode (`gcp.mode: simulated`, `directory.mode: simulated`, `credentials.mode: simulated`) supporting email-marker triggers:
- `*.ko@*` → Directory account inactive/KO
- `*.nocode@*` → Missing eligibility code
- `*.badcode@*` → Code not in allowlist
- `*.ghost@*` → Unknown user (`404`)
- `*.edslow@*` / `*.ederr@*` → Directory timeout / HTTP 503
- `*.ext@*` → External/contractor account
- `*.slow@*` / `*.iamslow@*` → Simulated Google license / credentials timeout (exercises Recovery Buffer)
- `*.idle@*` → Never uses license (exercises Idle Reclaim)

### 11.3 Quality Gates & Testing Requirements
- **TypeScript Strict Mode** (`strict: true`), ESLint + Prettier passing with zero warnings.
- **Unit Test Coverage:** >= 80% on domain logic (eligibility engine, seat accounting, rollover migration, queue prioritization, reconciliation).
- **Integration Tests:** Full API & scheduled job tests running against a real **PostgreSQL 16** container (Testcontainers / Docker Compose) using the simulated GCP & Directory providers.
- **UI Component Tests:** React Testing Library coverage for all 7 user center-frame states, admin approval/transfer flows, and CSV export.
- **OpenAPI 3.1 Specification:** Generated and validated for all backend endpoints.
- **Documentation:** Complete `README.md`, installation guide (New Backend System wiring), GCP IAM & Cloud Identity setup guide, extension-point developer guide, and architecture decision records (ADRs).

### 11.4 Recommended Outsourcing Milestones

| Milestone | Scope & Acceptance Criteria |
| :--- | :--- |
| **M1 — Foundation & Domain Core** | Monorepo scaffold, PostgreSQL Knex migrations, `app-config.yaml` schema, RBAC permissions, Extension Points, Deterministic Simulator, GCP Consumer Procurement & Cloud Identity Groups clients, Fulfilment pipeline & seat accounting with PostgreSQL integration tests. |
| **M2 — End-User Self-Service UI & Lifecycle Jobs** | 9-step Request Wizard, all 7 User States, My License & Renewal, Waiting List, Recovery Buffer, all 6 Scheduled Jobs (`buffer-retry`, `queue`, `subscription-refresh`, `purge`, `directory-recheck`, `housekeeping`), Shadow Mode, Notification engine. |
| **M3 — Admin Operations UI** | Approvals queue, Waiting List & Buffer admin views, Direct Assign / Admin Reservations / Atomic Transfers, Eligibility Allowlist CRUD, Deviations & Back-port resolution, Notifications journal, Link Registry, Audit log, CSV exports. |
| **M4 — Admin BI / KPI / Reporting & OSS Hardening** | Full Observability dashboard (Business KPIs, Consumption breakdown, Inventory with safe bulk actions, Technical KPIs, Job runner UI), Generic Bulk Importer, OpenAPI spec, E2E test suite, complete OSS documentation & Apache-2.0 compliance (`LICENSE`, `NOTICE`). |
