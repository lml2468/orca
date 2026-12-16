# GitLab Self-Managed connector

One Orca bot can monitor one private project. The bot's host polls the GitLab REST API over outbound HTTPS. It needs access to the instance and must trust its certificate. No webhook, mention, local clone or GitLab CLI login is required.

## Connect a project

1. Open **Bot → Connectors → Add → GitLab Self-Managed**. Choose the automation entry in the coding category. The GitLab MCP app is a separate integration.
2. Enter the instance URL, including any port and installation path, for example `https://gitlab.example.com:8443/gitlab`. Enter the numeric project ID or full path such as `platform/accounts`.
3. Use a [project access token](https://docs.gitlab.com/user/project/settings/project_access_tokens/) created for this project. The connector checks the private project, its ID and the associated project bot. Use `read_api` for preview or `api` to publish. Choose a role that can read the code and perform the desired operations. GitLab checks write permissions on each write. Saving the connection does not create a test comment.
4. Enable issue triage, merge request review, or both. Enter existing, comma-separated label names. Leave that field blank for comments only. For target branches use exact names or a trailing wildcard such as `main, release/*`. An empty branch list includes all targets.
5. Start in preview. Create a test issue and a ready merge request. Use **Sync now** and expand **Recent runs**. Enable **Automatic publishing** after checking the results. Use a token for the same bot when editing. Disconnect before changing bot identities or projects.

## What runs

- The host checks every minute while active. Busy runs, rate limits and sleep can delay the next check. It saves its progress after reading all pages, overlaps incremental windows by two minutes and refreshes open merge requests every 30 minutes. The first scan records existing open merge requests without reviewing the unchanged backlog.
- Only new, open, non-confidential issues are triaged. The bot suggests classification, priority, routing and any missing information. It can add allowed labels and post one note. It leaves assignees, existing labels, milestones and state alone. Scoped labels are excluded. GitLab accepts label names and can create a missing label if someone deletes it between validation and writing. Keep the list empty if that race is unacceptable.
- Drafts wait until ready. Forks are skipped. The host pins the review to GitLab's diff version and checks for new pushes before posting. Only the latest eligible version needs a review. A new review updates the same bot-authored summary. Partial coverage is indicated when a diff is truncated or files are skipped. A missing usable diff produces a retry. The connector never approves or merges.
- Preview sends the same input to the bot's configured model as publishing does. Confirm the provider is allowed to process this project's data. Issue descriptions, MR descriptions and selected patches may be retained in host session journals. The analysis session is tool-free. The host holds the project credential separately and handles all GitLab writes.
- Changing rules starts a new observation window. Preview results are never published retroactively. Pause stops new work and cancels active analysis. Resume catches up from the last completed scan. Changes already accepted by GitLab remain in place.

## Recovery

The host encrypts the token, pending work, checkpoints and recent results in its profile. Restarting resumes the queue. A failed delivery is checked against the bot's author ID and note marker before another write. If a note was edited, deleted or cannot be verified, check the actual discussion before using **Sync now**. Orca will not overwrite an unrecognized note. Disconnect removes the local binding and run history. It leaves existing GitLab notes, labels and the token on GitLab intact. Revoke unused tokens in GitLab.
