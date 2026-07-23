# Sprawl on Azure

Sprawl's Azure path has two deliberately separate parts:

1. `bootstrap-pilot.sh` creates the AKS cluster, a private Azure Container
   Registry, public TLS ingress, and passwordless GitHub-to-Azure identity.
2. GitHub Actions builds an immutable relay image and upgrades the checked-in
   Helm chart after each successful `main` build.

The fork syncs `block/buzz:main` once a day. A clean merge triggers the image
build explicitly, because pushes made by `GITHUB_TOKEN` do not recursively
start another workflow. Conflicts stop, preserve the Sprawl commits, and open
one `upstream-sync` issue for a person to resolve.

## Pilot versus production

`pilot-values.yaml` keeps PostgreSQL, Redis, and MinIO in the cluster as
single replicas. It is a cost-conscious evaluation environment, not the final
HA topology. Before production traffic, move those services to managed Azure
services, use `secrets.existingSecret`, run at least two relay replicas across
availability zones, and add tested database/object-storage backups.

## Required repository variables

The bootstrap sets these Actions variables:

- `AZURE_CLIENT_ID`
- `AZURE_TENANT_ID`
- `AZURE_SUBSCRIPTION_ID`
- `SPRAWL_ACR_NAME`
- `SPRAWL_ACR_LOGIN_SERVER`
- `SPRAWL_IMAGE_REPOSITORY`
- `SPRAWL_AKS_RESOURCE_GROUP`
- `SPRAWL_AKS_CLUSTER_NAME`
- `SPRAWL_RELAY_URL`
- `SPRAWL_OWNER_PUBKEY`

No Azure client secret is created. GitHub obtains a short-lived Azure token
through OIDC for runs on `main`. The federated subject includes Waypoint's
immutable organization and repository IDs, matching the organization's
customized GitHub OIDC claims even if either display name changes.

Run the bootstrap from the repository root:

```sh
export SPRAWL_OWNER_PUBKEY="<64-character-lowercase-hex-public-key>"
./deploy/azure/bootstrap-pilot.sh
```

The default cluster is `sprawl-pilot-aks` in `eastus2`, with one
`Standard_D2as_v5` node and AKS's free control-plane tier. Override any default
with the `SPRAWL_*` variables declared at the top of the script.

The cert-manager upgrade intentionally uses Helm's client-side update mode.
AKS adds an admission-managed selector to its webhook configuration; this
avoids a Helm 4 server-side ownership conflict on repeat bootstrap runs.

## Routine operations

Run the upstream sync immediately:

```sh
gh workflow run sprawl-sync-upstream.yml --repo waypoint-transit/sprawl
```

Deploy an already-built image:

```sh
gh workflow run sprawl-deploy-azure.yml \
  --repo waypoint-transit/sprawl \
  --ref main \
  -f image_tag=sha-abcdef0
```

Inspect the relay:

```sh
az aks get-credentials \
  --resource-group sprawl-pilot-rg \
  --name sprawl-pilot-aks \
  --admin
kubectl get pods,ingress,pvc --namespace sprawl
```

## Patch maintenance

Keep Waypoint changes as small commits on `main`, preferably merged through
pull requests. The daily job asks GitHub to merge upstream into that branch;
it never resets, force-pushes, or rebases away local commits. When a patch is
accepted upstream, remove the local commit during the next conflict-resolution
PR so the fork stays shallow.
