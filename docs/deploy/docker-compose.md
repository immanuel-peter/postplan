# Docker Compose

Use the [included stack](../../compose.yaml) on a single host with a reverse proxy. This production setup hasn't been tested end to end.

1. In a fresh checkout, create a private `.env` with the [shared app settings](README.md#shared-setup). Skip `DATABASE_URL` and `S3_*`. Compose builds them from the settings below.
2. Set unique random values for `POSTGRES_PASSWORD`, `GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN`, `GARAGE_METRICS_TOKEN`, `GARAGE_ACCESS_KEY`, and `GARAGE_SECRET_KEY`. Use 32 random bytes encoded as hex for the RPC secret and a URL-safe database password.
3. With [Compose 2.24.4 or newer](https://docs.docker.com/reference/compose-file/merge/), save this as `compose.override.yaml` beside `compose.yaml` to keep PostgreSQL and Garage private.

```yaml
services:
  postgres:
    ports: !reset []
  garage:
    ports: !reset []
  app:
    ports: !override ["127.0.0.1:3005:3005"]
```

Run `docker compose up --build -d`. Configure your host's HTTPS reverse proxy to forward both names to `http://127.0.0.1:3005`, then [verify](README.md#verify).

Keep the `postgres-data`, `garage-meta`, and `garage-data` volumes across upgrades. Running `docker compose down -v` deletes them.
