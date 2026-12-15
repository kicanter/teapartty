#!/usr/bin/env bash

# Pushes a session image to Azure Container Registry. Needs the Azure CLI, logged in with push rights on the registry
# (AcrPush). The subscription comes from Terraform's state (infra/), never the Azure CLI's default, and so does the
# registry unless you name one.
#
#   sandbox/push.sh [registry name] [local tag] [remote tag]
#   e.g. sandbox/push.sh "" teapartty-session:dev teapartty-session:v1

set -euo pipefail

output() { terraform -chdir="$(dirname "$0")/../infra" output -raw "$1"; }

registry="${1:-$(output registry)}"
local_tag="${2:-teapartty-session:dev}"
remote_tag="${3:-$local_tag}"

az acr login --name "$registry" --subscription "$(output subscription_id)"
docker tag "$local_tag" "$registry.azurecr.io/$remote_tag"
docker push "$registry.azurecr.io/$remote_tag"
