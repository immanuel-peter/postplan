# Render

Use a Docker web service, Render Postgres, and Cloudflare R2. This guide hasn't been tested end to end.

1. Create [Render Postgres](https://render.com/docs/postgresql-creating-connecting) in the same region as the web service. Use its internal URL for `DATABASE_URL`.
2. Create a private R2 bucket and [issue an Object Read & Write token](https://developers.cloudflare.com/r2/api/s3/tokens/) scoped to that bucket. Use the resulting access key ID and secret access key for Postplan's S3 credentials.
3. Create a [web service](https://render.com/docs/web-services) from this repository using Docker. Keep the default image command and Render's `PORT`. Set the health check path to `/readyz`.
4. Set the [shared variables](README.md#shared-setup) with `S3_REGION=auto`, `S3_ENDPOINT_URL=https://<account-id>.r2.cloudflarestorage.com`, and `S3_BUCKET` set to your bucket name.
5. Add both `postplan.example.com` and `*.postplan.example.com` under **Custom Domains**. Copy Render's [wildcard DNS records](https://render.com/docs/custom-domains#wildcard-domains), including the `_acme-challenge` and `_cf-custom-hostname` CNAMEs. Once both domains are verified, [check the deployment](README.md#verify).
