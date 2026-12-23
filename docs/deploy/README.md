# Deploy Postplan

Choose [AWS](aws.md), [Docker Compose](docker-compose.md), [Render](render.md), or [Kubernetes](kubernetes.md). These guides haven't been tested end to end.

## Shared setup

Replace `postplan.example.com` with your domain. Route it and `*.postplan.example.com` to the same app over HTTPS. Cover both names with TLS and preserve the original `Host` header so Postplan can distinguish the dashboard, public drafts, and assets.

The [Docker image](../../Dockerfile) runs migrations before starting the server. Set these variables in your deployment environment. Compose sets `DATABASE_URL` and the `S3_*` variables for you.

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `BASE_DOMAIN` | `postplan.example.com` (no scheme or port) |
| `DATABASE_URL` | PostgreSQL connection URL with permission to run migrations |
| `S3_ENDPOINT_URL`, `S3_REGION`, `S3_BUCKET` | S3 API endpoint, region, and private bucket name |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Credentials to list the bucket and read, write, and delete objects |
| `TOKEN_PEPPER` | Random secret. Keep it stable across deploys or existing API keys will break. |
| `BOOTSTRAP_TOKEN` | Full-access API token starting with `pp_` followed by a random secret |
| `ADMIN_SETUP_SECRET` | Separate random secret for first passkey enrollment |
| `ADMIN_RECOVERY_SECRET` | Optional one-use secret to replace all passkeys |

Back up PostgreSQL for metadata and the bucket for draft HTML and assets.

## Verify

1. Check that `https://postplan.example.com/readyz` returns HTTP 200. This checks PostgreSQL and bucket access.
2. Open `https://postplan.example.com/setup` and enroll a passkey with `ADMIN_SETUP_SECRET`.
3. Publish a draft using your domain and bootstrap token. Open its public URL to check wildcard DNS and TLS.
