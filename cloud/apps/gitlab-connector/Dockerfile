ARG NODE_IMAGE=node:24.22.2-alpine@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85
FROM ${NODE_IMAGE} AS build
WORKDIR /workspace/cloud
ENV PATH="/opt/pnpm/node_modules/.bin:$PATH"
COPY cloud/package.json cloud/pnpm-workspace.yaml cloud/pnpm-lock.yaml cloud/tsconfig.base.json ./
COPY cloud/patches patches
COPY cloud/apps/gitlab-connector/package.json apps/gitlab-connector/
RUN npm install --prefix /opt/pnpm --ignore-scripts --no-audit --no-fund "$(node -p 'require("./package.json").packageManager.split("+")[0]')" \
  && pnpm install --filter @orca-cloud/gitlab-connector --frozen-lockfile
COPY cloud/apps/gitlab-connector apps/gitlab-connector
COPY src/main/gitlab/triage/gitlab-project-contract.ts \
     src/main/gitlab/triage/gitlab-project-feed.ts \
     src/main/gitlab/triage/gitlab-project-reads.ts \
     src/main/gitlab/triage/gitlab-project-receipts.ts \
     src/main/gitlab/triage/gitlab-triage-binding.ts \
     src/main/gitlab/triage/gitlab-triage-event.ts \
     src/main/gitlab/triage/gitlab-triage-receiver.ts \
     /workspace/src/main/gitlab/triage/
COPY src/main/diagnostics /workspace/src/main/diagnostics
COPY src/main/sqlite /workspace/src/main/sqlite
COPY src/main/orcad/credentials/orcad-secret-sealing.ts /workspace/src/main/orcad/credentials/orcad-secret-sealing.ts
COPY src/shared/schema/lazy-zod-schema.ts /workspace/src/shared/schema/lazy-zod-schema.ts
RUN pnpm --filter @orca-cloud/gitlab-connector build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
ENV GITLAB_CONNECTOR_DATA_DIR=/var/lib/gitlab-connector
ENV GITLAB_CONNECTOR_BIND=0.0.0.0
RUN mkdir -p "$GITLAB_CONNECTOR_DATA_DIR" \
  && chown node:node "$GITLAB_CONNECTOR_DATA_DIR" \
  && chmod 0700 "$GITLAB_CONNECTOR_DATA_DIR"
COPY --from=build --chmod=0755 /workspace/cloud/apps/gitlab-connector/dist/index.js /usr/local/bin/gitlab-connector
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["gitlab-connector", "health"]
ENTRYPOINT ["gitlab-connector"]
CMD ["serve"]
