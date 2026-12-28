### Changed

- CI templates: a tighter identity for applying the IAM. GitHub: bound to the workflow file, on a push to the protected
  branch, in a job of its own. GitLab: a protected branch and a push pipeline are required. A pull or merge request is
  validated without any Google Cloud credential.

### To do when you upgrade

- If you copied a template, move in this order so that access is not lost: protect the branch; add the new attribute
  mappings and condition to your provider; grant `roles/iam.workloadIdentityUser` to the new member (GitHub: the
  `attribute.workflow_ref` set; GitLab: the branch subject); then remove the former grant. Take the new template: its
  header gives each value.
