# GitLab Self-Managed connector

One Orca Bot can receive events from one private GitLab project. The Host polls the project over HTTPS and delivers each event as the opening message of a background Bot session.

## Connect a project

1. Open **Bot → Connectors → Add → GitLab Self-Managed**.
2. Enter the instance URL and the numeric project ID or full project path. Include any port and installation path in the URL, for example `https://gitlab.example.com:8443/gitlab`.
3. Give the Host a [project access token](https://docs.gitlab.com/user/project/settings/project_access_tokens/) with `read_api`. If the Bot's workflow uses [glab](https://docs.gitlab.com/cli/auth/login/), configure it in the Bot's execution environment under the appropriate GitLab identity. Configure TLS trust wherever GitLab is accessed.
4. Select new Issues, ready merge requests, or both. MR target branches accept exact names and trailing wildcards such as `release/*`.
5. Create a test Issue or ready MR and choose **Sync now**. **Recent deliveries** shows when the Bot session accepted the event.

## Polling and delivery

The Host polls every minute while active. It persists its checkpoint and queue, overlaps incremental windows by two minutes, and refreshes open MRs every 30 minutes. Eligible input includes new open non-confidential Issues and ready same-project MRs. An MR becoming ready, changing its head commit, or changing its target branch can generate an event. Updating comments or labels alone does not generate a new event.

Delivery completes when the event is saved as the opening message in the Bot session. A failed delivery stays queued for another attempt with the same event ID. Pausing or disconnecting stops new deliveries. A Bot session that has already accepted an event runs independently.

The Bot's instructions, skills, normal permissions and own `glab` credentials govern analysis, labels, comments and native MR reviews. The event supplies project and item identifiers and, for an MR, the observed head and target branch. The Connector does not receive execution results, verify GitLab writes, or retry Bot work.
