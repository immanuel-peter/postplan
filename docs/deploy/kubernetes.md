# Kubernetes

Use an existing cluster with an Ingress controller, external PostgreSQL, and a private S3-compatible bucket. This guide hasn't been tested end to end.

1. Build the image from the [Dockerfile](../../Dockerfile) and push it to a registry your cluster can pull from.
2. Put the [shared variables](README.md#shared-setup) in a Secret named `postplan`. Create a Deployment with one replica and load the Secret through `envFrom[].secretRef`. Keep the image's startup command.
3. Set HTTP probes on port `3000` using `/healthz` for liveness and `/readyz` for readiness.
4. Create a ClusterIP Service that selects the Postplan pods and maps port `80` to container port `3000`.
5. Add [Ingress](https://kubernetes.io/docs/concepts/services-networking/ingress/) rules for `postplan.example.com` and `*.postplan.example.com`. Route path `/` with `pathType: Prefix` to the Service on port `80`. Quote the wildcard hostname in YAML.
6. List both names in `spec.tls[].hosts` and reference a TLS Secret covering both. Point both DNS records at the Ingress address, then [verify](README.md#verify).
