### Changed

- CI templates: a tighter identity for applying the IAM. GitHub: bound to the workflow file, on a push to the protected
  branch, in a job of its own. GitLab: a protected branch and a push pipeline are required. A pull or merge request no
  longer shows a plan: it is only validated, without any Google Cloud credential. Manual, scheduled, web, API and
  triggered runs no longer get the identity.

### To do when you upgrade

- If you copied a template, move in this order so that access is not lost: protect the branch; create a workload
  identity pool and provider of this project's own with the mappings and condition of the template's header; grant
  `roles/iam.workloadIdentityUser` to the new member, the former grant still there; point the pipeline at the new
  provider (GitHub: `WIF_PROVIDER`; GitLab: `WIF_PROVIDER` and `WIF_AUDIENCE`); see one push run work, restoring the former
  values if it does not; then remove the former grant. Only if your present pool and provider serve this project alone
  may you add the mappings and the condition to that provider instead.
