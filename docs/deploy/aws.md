# AWS

Use ECS Fargate with RDS for PostgreSQL and a private S3 bucket. This guide hasn't been tested end to end.

1. Build the image from the [Dockerfile](../../Dockerfile) and push it to Amazon ECR.
2. Create an RDS database and an S3 bucket in the same region. Allow PostgreSQL connections from the task security group. Use the RDS hostname and [enable TLS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html) in `DATABASE_URL`.
3. Configure the [shared variables](README.md#shared-setup) in a Fargate task definition. For example, use `S3_REGION=us-east-1`, `S3_ENDPOINT_URL=https://s3.us-east-1.amazonaws.com`, and `S3_ADDRESSING_STYLE=virtual`.
4. Inject credentials through [Secrets Manager](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html). Postplan reads explicit S3 keys, so a task role alone won't work. Grant `s3:ListBucket` on the bucket and `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on its objects.
5. Create an ECS service with one task behind an [Application Load Balancer](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/alb.html). Use an `ip` target group on HTTP port `3000` with health check `/readyz`.
6. Attach an ACM certificate covering both names to the HTTPS listener. Point both Route 53 alias records at the load balancer, then [verify](README.md#verify).
