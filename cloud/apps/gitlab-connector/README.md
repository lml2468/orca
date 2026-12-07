# Self-managed GitLab Connector

This standalone Linux service receives Issue and Comment webhooks, persists their delivery metadata in SQLite and offers a project-scoped read API. The Orca Host may be offline during delivery.

## Build and run

From the repository root:

```sh
docker build -f cloud/apps/gitlab-connector/Dockerfile -t gitlab-connector .
docker volume create gitlab-connector
docker run -d --name gitlab-connector -p 127.0.0.1:8080:8080 \
  --mount type=volume,src=gitlab-connector,dst=/var/lib/gitlab-connector \
  --mount type=bind,src=/absolute/path/to/key,dst=/run/secrets/connector-key,readonly \
  -e GITLAB_CONNECTOR_KEY_FILE=/run/secrets/connector-key gitlab-connector
```

Use a file containing 32 random bytes in hex for the Connector sealing key. Use a stable volume and preserve its key when updating or restoring. The container runs as UID 1000. If GitLab uses an internal CA, mount its certificate bundle and configure `NODE_EXTRA_CA_CERTS`. Expose the webhook path to GitLab and the read API paths to authorized internal consumers through HTTPS.

## Bind a project

Create a project access token scoped to `read_api` and give it a role that can read ordinary project issues. Provide a JSON object with `instanceUrl` (HTTPS), numeric `projectId`, `projectAccessToken`, `webhookSecret` and `consumerToken`. Generate the two secrets separately with at least 32 characters each.

```sh
docker exec -i gitlab-connector gitlab-connector bind < /absolute/path/to/binding.json
```

Configure GitLab to send Issue and Comment events to the returned `callbackPath` over HTTPS with `webhookSecret`. Use the returned `hookId` and `consumerToken` to bind the project to an existing Orca Bot on its desktop or Host. Bot inference follows that Bot's existing agent and model settings. A successful webhook receipt means the event has been durably stored.

## Read and recover

```sh
docker exec gitlab-connector gitlab-connector health
docker exec gitlab-connector gitlab-connector list
docker exec gitlab-connector gitlab-connector inbox "$HOOK_ID"
```

A client presents `Authorization: Bearer <consumerToken>` on
`GET /gitlab/v1/projects/<hook-id>/events?after=<sequence>` and
`GET /gitlab/v1/projects/<hook-id>/issues/<iid>`. For an Issue comment event, supply
`?note=<note-id>` when reading the Issue. A client owns its cursor. Keep the Connector
and its volume in sync when restoring so the cursor continues to refer to the same stream.

An earlier standalone volume retains project bindings and delivery IDs when upgraded.
Rebind the project with a consumer token before reading the feed. Existing historical
decision tables stay in that volume. The Bot records new results in the Host profile.
The old standalone model settings and policy in project binding JSON are replaced by
the [Host's Bot assignment](../../../docs/site/content/docs/remote-servers.mdx).
