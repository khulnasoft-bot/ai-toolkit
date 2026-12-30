# API and CLI Blueprint

## 1. API design

Use a versioned REST API initially, with server-sent events or WebSocket subscriptions for task progress where appropriate. Keep public schemas separate from internal database models.

### Resource endpoints

| Method | Endpoint                                | Purpose                                      |
| ------ | --------------------------------------- | -------------------------------------------- |
| POST   | `/v1/projects`                          | Create project                               |
| GET    | `/v1/projects/{projectId}`              | Read project                                 |
| POST   | `/v1/projects/{projectId}/repositories` | Connect repository                           |
| POST   | `/v1/repositories/{repositoryId}/index` | Request indexing                             |
| GET    | `/v1/repositories/{repositoryId}/graph` | Retrieve architecture graph                  |
| POST   | `/v1/tasks`                             | Submit engineering task                      |
| GET    | `/v1/tasks/{taskId}`                    | Read task state                              |
| POST   | `/v1/tasks/{taskId}/cancel`             | Cancel task                                  |
| POST   | `/v1/tasks/{taskId}/plan`               | Create and persist a plan preview            |
| GET    | `/v1/tasks/{taskId}/plan`               | Retrieve the task's plan                     |
| GET    | `/v1/tasks/{taskId}/events`             | Read task event snapshot                     |
| GET    | `/v1/tasks/{taskId}/events/stream`      | SSE stream of task events                    |
| GET    | `/v1/tasks/{taskId}/artifacts`          | List candidate/evidence artifacts            |
| POST   | `/v1/tasks/{taskId}/approvals`          | Grant/reject scoped approval                 |
| GET    | `/v1/tasks/{taskId}/approval-requests`  | List approval requests for a task            |
| POST   | `/v1/tasks/{taskId}/approval-requests`  | Request publication approval                 |
| GET    | `/v1/approval-requests`                 | List approval requests (`?status`,`?taskId`) |
| POST   | `/v1/approval-requests/{id}/decision`   | Approve/reject a pending request             |
| POST   | `/v1/tasks/{taskId}/publish`            | Request authorized draft-PR publication      |
| GET    | `/v1/workers`                           | Admin worker inventory                       |
| GET    | `/v1/audit-events`                      | Authorized audit query                       |

Use idempotency keys for task creation and any endpoint causing external side effects.

Plan creation is idempotent and does not advance or execute the task. A new plan
may be created only while the task is `submitted`; once stored, the same plan is
returned for subsequent create requests.

Approvals are bound to the exact verified candidate: `POST .../approvals` is
accepted only once a verified manifest exists, and `candidateTreeSha` must match
it. `POST .../publish` resolves the latest verified manifest and its candidate
patch from task artifacts, requires an approval when the task policy mandates
one, and drives the task `verified → awaiting_publication_authorization →
publishing → completed`. A publisher rejection leaves the task in
`awaiting_publication_authorization` so it can be retried.

Approval requests provide the durable human-intervention path. A publish
attempt that lacks a required approval automatically leaves a `pending`
approval request bound to the verified manifest; requests can also be created
explicitly and are idempotent per candidate. Requests carry the bound
repository/base/candidate-tree/target-branch/manifest snapshot, an optional
decision deadline, and transition `pending → approved | rejected | expired`.
`POST .../decision` re-validates the binding against the _current_ verified
manifest — a superseded candidate fails closed — and an approval grants a
fully bound, single-use `PublicationApproval`. Pending requests past
`expiresAt` lazily transition to `expired` on read.

## 2. Task submission contract

Required fields:

- Project and repository identifiers.
- Pinned base revision (or an explicit server-side resolution policy).
- Objective.
- Acceptance criteria.
- Allowed and forbidden path scopes.
- Budget/deadline.
- Required capabilities.
- Approval policy.

Reject ambiguous or unbounded side effects before scheduling.

## 3. CLI command grammar

```text
aitk
├── init
├── auth
├── project
│   ├── create
│   ├── list
│   └── use
├── repo
│   ├── connect
│   ├── analyze
│   ├── map
│   ├── search
│   └── impact
├── task
│   ├── create
│   ├── show
│   ├── list
│   ├── logs
│   ├── cancel
│   └── resume
├── plan
│   ├── create
│   └── show
├── agent
│   └── inspect
├── verify
├── review
├── artifact
│   └── inspect
├── approval
│   ├── list
│   ├── approve
│   └── reject
├── pr
│   └── create --draft
├── worker
│   └── status
└── config
```

## 4. Example developer flow

```bash
# Initialize local configuration
aitk init

# Connect or select a project/repository
aitk repo connect https://github.com/acme/service

# Build or refresh repository intelligence
aitk repo analyze

# Ask an evidence-backed architecture question
aitk repo map --focus packages/api

# Create a bounded engineering task
aitk task create \
  --repo acme/service \
  --base-sha <commit-sha> \
  --objective "Add request correlation IDs" \
  --acceptance-file .aitk/acceptance.yaml

# Inspect plan and progress
aitk plan create <task-id>
aitk task show <task-id>
aitk plan show <task-id>
aitk task logs <task-id> --follow

# Inspect the verified candidate
aitk verify <task-id>
aitk artifact inspect <artifact-id>

# Request draft-PR publication after approval
aitk pr create <task-id> --draft
```

## 5. CLI UX requirements

- Human-friendly interactive mode with arrow-key selection and confirmations.
- Stable `--json` output for scripts.
- Non-interactive mode for CI.
- Clear exit codes and actionable errors.
- Never print secret values.
- Show the task ID and trace ID in errors.
- Support cancellation via Ctrl-C and resumable task IDs.
- Keep prompts and display code separate from execution policy.

## 6. API security

Authenticate users and service identities. Authorize every project/repository action. Use short-lived tokens, rate limits, request-size bounds, audit events, strict CORS/CSRF policy for browser clients and explicit webhook signature verification. Treat repository URLs and webhook payloads as untrusted input.
