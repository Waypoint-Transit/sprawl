#!/usr/bin/env bash
set -euo pipefail

# Idempotent Azure CLI bootstrap for the cost-conscious Sprawl pilot.
# It intentionally does not create managed Postgres/Redis/object storage; see
# README.md before treating this environment as production.

readonly REPOSITORY="${SPRAWL_GITHUB_REPOSITORY:-Waypoint-Transit/sprawl}"
readonly LOCATION="${SPRAWL_AZURE_LOCATION:-eastus2}"
readonly RESOURCE_GROUP="${SPRAWL_AZURE_RESOURCE_GROUP:-sprawl-pilot-rg}"
readonly CLUSTER_NAME="${SPRAWL_AKS_CLUSTER_NAME:-sprawl-pilot-aks}"
readonly NODE_SIZE="${SPRAWL_AKS_NODE_SIZE:-Standard_D2as_v5}"
readonly APP_DISPLAY_NAME="${SPRAWL_AZURE_APP_NAME:-sprawl-github-actions}"
readonly INGRESS_NGINX_VERSION="${SPRAWL_INGRESS_NGINX_VERSION:-4.15.1}"
readonly CERT_MANAGER_VERSION="${SPRAWL_CERT_MANAGER_VERSION:-v1.21.0}"
readonly ACME_EMAIL="${SPRAWL_ACME_EMAIL:-engineering@waypointtransit.com}"

for command in az gh helm kubectl jq; do
  if ! command -v "${command}" >/dev/null 2>&1; then
    echo "Required command is missing: ${command}" >&2
    exit 1
  fi
done

subscription_id="$(az account show --query id --output tsv)"
tenant_id="$(az account show --query tenantId --output tsv)"
subscription_fragment="${subscription_id%%-*}"
repository_owner="${REPOSITORY%%/*}"
repository_name="${REPOSITORY#*/}"
repository_owner_id="$(gh api "orgs/${repository_owner}" --jq .id)"
repository_id="$(gh api "repos/${REPOSITORY}" --jq .id)"
oidc_subject="repo:${repository_owner}@${repository_owner_id}/${repository_name}@${repository_id}:ref:refs/heads/main"
readonly ACR_NAME="${SPRAWL_ACR_NAME:-sprawl${subscription_fragment}acr}"
dns_label="${SPRAWL_AZURE_DNS_LABEL:-sprawl-waypoint-${subscription_fragment}}"
relay_url="wss://${dns_label}.${LOCATION}.cloudapp.azure.com"

if [[ -z "${SPRAWL_OWNER_PUBKEY:-}" ]]; then
  echo "Set SPRAWL_OWNER_PUBKEY to the operator's 64-character lowercase Nostr public key." >&2
  echo "Generate and securely retain its private key with: cargo run -p buzz-admin -- generate-key" >&2
  exit 1
fi
if [[ ! "${SPRAWL_OWNER_PUBKEY}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "SPRAWL_OWNER_PUBKEY must be 64 lowercase hex characters." >&2
  exit 1
fi

for provider in Microsoft.ContainerService Microsoft.Compute Microsoft.Network Microsoft.Storage Microsoft.ContainerRegistry; do
  registration_state="$(
    az provider show \
      --namespace "${provider}" \
      --query registrationState \
      --output tsv
  )"
  if [[ "${registration_state}" != "Registered" ]]; then
    az provider register \
      --namespace "${provider}" \
      --wait
  fi
done

if ! az group show --name "${RESOURCE_GROUP}" >/dev/null 2>&1; then
  az group create \
    --name "${RESOURCE_GROUP}" \
    --location "${LOCATION}" \
    --tags application=sprawl environment=pilot managed-by=azure-cli \
    --output none
fi

if ! az aks show --resource-group "${RESOURCE_GROUP}" --name "${CLUSTER_NAME}" >/dev/null 2>&1; then
  az aks create \
    --resource-group "${RESOURCE_GROUP}" \
    --name "${CLUSTER_NAME}" \
    --location "${LOCATION}" \
    --tier free \
    --node-count 1 \
    --node-vm-size "${NODE_SIZE}" \
    --node-osdisk-size 64 \
    --node-osdisk-type Managed \
    --enable-managed-identity \
    --enable-oidc-issuer \
    --enable-workload-identity \
    --network-plugin azure \
    --network-plugin-mode overlay \
    --generate-ssh-keys \
    --tags application=sprawl environment=pilot \
    --output none
fi

if ! az acr show --name "${ACR_NAME}" >/dev/null 2>&1; then
  az acr create \
    --resource-group "${RESOURCE_GROUP}" \
    --name "${ACR_NAME}" \
    --location "${LOCATION}" \
    --sku Basic \
    --admin-enabled false \
    --tags application=sprawl environment=pilot \
    --output none
fi

az aks get-credentials \
  --resource-group "${RESOURCE_GROUP}" \
  --name "${CLUSTER_NAME}" \
  --admin \
  --overwrite-existing \
  --output none

helm repo add ingress-nginx https://kubernetes.github.io/ingress-nginx --force-update
helm repo add jetstack https://charts.jetstack.io --force-update
helm repo update

helm upgrade --install ingress-nginx ingress-nginx/ingress-nginx \
  --version "${INGRESS_NGINX_VERSION}" \
  --namespace ingress-nginx \
  --create-namespace \
  --wait \
  --timeout 10m \
  --set-string "controller.service.annotations.service\\.beta\\.kubernetes\\.io/azure-dns-label-name=${dns_label}" \
  --set controller.service.externalTrafficPolicy=Local

helm upgrade --install cert-manager jetstack/cert-manager \
  --version "${CERT_MANAGER_VERSION}" \
  --namespace cert-manager \
  --create-namespace \
  --wait \
  --timeout 10m \
  --server-side=false \
  --set crds.enabled=true

kubectl apply -f - <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: letsencrypt-production
spec:
  acme:
    email: ${ACME_EMAIL}
    privateKeySecretRef:
      name: letsencrypt-production
    server: https://acme-v02.api.letsencrypt.org/directory
    solvers:
      - http01:
          ingress:
            ingressClassName: nginx
EOF

app_id="$(
  az ad app list \
    --display-name "${APP_DISPLAY_NAME}" \
    --query '[0].appId' \
    --output tsv
)"
if [[ -z "${app_id}" ]]; then
  app_id="$(
    az ad app create \
      --display-name "${APP_DISPLAY_NAME}" \
      --sign-in-audience AzureADMyOrg \
      --query appId \
      --output tsv
  )"
fi

app_object_id="$(
  az ad app show \
    --id "${app_id}" \
    --query id \
    --output tsv
)"
service_principal_object_id="$(
  az ad sp list \
    --filter "appId eq '${app_id}'" \
    --query '[0].id' \
    --output tsv
)"
if [[ -z "${service_principal_object_id}" ]]; then
  service_principal_object_id="$(
    az ad sp create \
      --id "${app_id}" \
      --query id \
      --output tsv
  )"
fi

credential_name="github-main"
existing_credential_subject="$(
  az ad app federated-credential list \
    --id "${app_object_id}" \
    --query "[?name=='${credential_name}'].subject | [0]" \
    --output tsv
)"
credential="$(
  jq -n \
    --arg subject "${oidc_subject}" \
    '{
      issuer: "https://token.actions.githubusercontent.com",
      subject: $subject,
      audiences: ["api://AzureADTokenExchange"],
      description: "Sprawl builds and deployments from the main branch"
    }'
)"
if [[ -z "${existing_credential_subject}" ]]; then
  create_credential="$(
    jq \
      --arg name "${credential_name}" \
      '. + {name: $name}' \
      <<<"${credential}"
  )"
  az ad app federated-credential create \
    --id "${app_object_id}" \
    --parameters "${create_credential}" \
    --output none
elif [[ "${existing_credential_subject}" != "${oidc_subject}" ]]; then
  az ad app federated-credential update \
    --id "${app_object_id}" \
    --federated-credential-id "${credential_name}" \
    --parameters "${credential}" \
    --output none
fi

aks_id="$(
  az aks show \
    --resource-group "${RESOURCE_GROUP}" \
    --name "${CLUSTER_NAME}" \
    --query id \
    --output tsv
)"
acr_id="$(az acr show --name "${ACR_NAME}" --query id --output tsv)"
kubelet_object_id="$(
  az aks show \
    --resource-group "${RESOURCE_GROUP}" \
    --name "${CLUSTER_NAME}" \
    --query identityProfile.kubeletidentity.objectId \
    --output tsv
)"
role_count="$(
  az role assignment list \
    --assignee "${service_principal_object_id}" \
    --scope "${aks_id}" \
    --query "[?roleDefinitionName=='Azure Kubernetes Service Cluster Admin Role'] | length(@)" \
    --output tsv
)"
if [[ "${role_count}" == "0" ]]; then
  az role assignment create \
    --assignee-object-id "${service_principal_object_id}" \
    --assignee-principal-type ServicePrincipal \
    --role "Azure Kubernetes Service Cluster Admin Role" \
    --scope "${aks_id}" \
    --output none
fi

acr_push_role_count="$(
  az role assignment list \
    --assignee "${service_principal_object_id}" \
    --scope "${acr_id}" \
    --query "[?roleDefinitionName=='AcrPush'] | length(@)" \
    --output tsv
)"
if [[ "${acr_push_role_count}" == "0" ]]; then
  az role assignment create \
    --assignee-object-id "${service_principal_object_id}" \
    --assignee-principal-type ServicePrincipal \
    --role AcrPush \
    --scope "${acr_id}" \
    --output none
fi

acr_pull_role_count="$(
  az role assignment list \
    --assignee "${kubelet_object_id}" \
    --scope "${acr_id}" \
    --query "[?roleDefinitionName=='AcrPull'] | length(@)" \
    --output tsv
)"
if [[ "${acr_pull_role_count}" == "0" ]]; then
  az role assignment create \
    --assignee-object-id "${kubelet_object_id}" \
    --assignee-principal-type ServicePrincipal \
    --role AcrPull \
    --scope "${acr_id}" \
    --output none
fi

gh variable set AZURE_CLIENT_ID --repo "${REPOSITORY}" --body "${app_id}"
gh variable set AZURE_TENANT_ID --repo "${REPOSITORY}" --body "${tenant_id}"
gh variable set AZURE_SUBSCRIPTION_ID --repo "${REPOSITORY}" --body "${subscription_id}"
gh variable set SPRAWL_ACR_NAME --repo "${REPOSITORY}" --body "${ACR_NAME}"
gh variable set SPRAWL_ACR_LOGIN_SERVER --repo "${REPOSITORY}" --body "${ACR_NAME}.azurecr.io"
gh variable set SPRAWL_IMAGE_REPOSITORY --repo "${REPOSITORY}" --body "${ACR_NAME}.azurecr.io/sprawl/buzz"
gh variable set SPRAWL_AKS_RESOURCE_GROUP --repo "${REPOSITORY}" --body "${RESOURCE_GROUP}"
gh variable set SPRAWL_AKS_CLUSTER_NAME --repo "${REPOSITORY}" --body "${CLUSTER_NAME}"
gh variable set SPRAWL_RELAY_URL --repo "${REPOSITORY}" --body "${relay_url}"
gh variable set SPRAWL_OWNER_PUBKEY --repo "${REPOSITORY}" --body "${SPRAWL_OWNER_PUBKEY}"

echo "Azure pilot bootstrap complete."
echo "Relay URL: ${relay_url}"
echo "AKS cluster: ${RESOURCE_GROUP}/${CLUSTER_NAME}"
echo "GitHub OIDC application: ${app_id}"
