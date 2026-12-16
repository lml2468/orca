# GitLab Self-Managed connector

One Orca Bot can monitor one private project. The Host polls GitLab over HTTPS, queues eligible tasks, and starts the Bot session. The Bot uses `glab` and its GitLab credentials in its own execution environment to read current evidence, add labels, publish notes, and verify the results. Codex and Claude Bots use a dedicated local tool for this work.

## Connect a project

1. Open **Bot → Connectors → Add → GitLab Self-Managed** and choose the automation entry.
2. Enter the instance URL, including any port and installation path, such as `https://gitlab.example.com:8443/gitlab`, and the numeric project ID or full project path.
3. Give the Host a [project access token](https://docs.gitlab.com/user/project/settings/project_access_tokens/) with `read_api` for polling. Install and authenticate [glab](https://docs.gitlab.com/cli/auth/login/) for the same project in the Bot's actual execution environment. That login needs `read_api` for previews or `api` with an appropriate project role for GitLab writes. Configure trust for the instance's TLS certificate on both sides. The Bot's authenticated GitLab identity is recorded when it first processes a task.
4. Enable Issue triage, MR review, or both. Choose existing comma-separated labels. An empty list allows comments only. Target branches accept exact names or a trailing wildcard such as `release/*`.
5. Start in preview, create a test Issue or ready MR, and use **Sync now**. Check **Recent runs** before turning on **Automatic publishing**. A paired Bot uses the `glab` installed and authenticated on its own server.

## What runs

- The Host polls every minute while active. It advances its cursor after reading the required pages, overlaps the incremental windows by two minutes and refreshes open MRs every 30 minutes.
- The Bot triages new, open, public-to-the-project Issues. It can add existing, allowed, non-scoped labels and maintain one comment with its assessment. The Host also checks for replies to outstanding requests for details. The Bot reads those replies and updates its own comment when the evidence changes. GitLab may create a label if someone deletes it between validation and application.
- MR drafts wait until ready. Reviews cover eligible same-project MRs and pin the analysis to a diff version. Each native GitLab review includes a summary and starts a line discussion for each verified finding. The result indicates partial coverage if patches were skipped or truncated. Use a dedicated Bot identity so its pending draft comments belong to this workflow.
- Preview uses the configured Bot model. Issue descriptions, relevant comments and MR patches can appear in the Bot's session journal. Enabling publishing applies to the new observation window.

## Review outcome contract

The Bot selects the outcome. Pass it separately from the analysis as the `submit` tool’s `outcome` field. Accepted values are `comment`, `approve`, and `request_changes`. Omission retains the existing Comment behavior.

The Bot's local `submit` tool validates the value, invokes the corresponding native GitLab review operation through local `glab`, and reads back the outcome. Approve supplies the reviewed head SHA to GitLab. Request changes requires the Bot to be an assigned reviewer. GitLab project permissions and merge rules govern the effects of each outcome.

## Recovery

The Host encrypts the polling credential, queue, checkpoints and run history in its profile. Pause stops new work and invalidates checkpoints for the running task. Restarting resumes queued work. Before retrying a lost write response, the Bot reads GitLab and checks the author, comment ID and marker. If GitLab's state cannot be confirmed or a managed note was edited, check the original discussion before retrying.
