#!/usr/bin/env bash

# Pushes a session image to Azure Container Registry. Needs the Azure CLI, logged in with push rights on the registry
# (AcrPush).
#
#   sandbox/push.sh <registry name> [local tag] [remote tag]
#   e.g. sandbox/push.sh teaparttyacr teapartty-session:dev teapartty-session:v1

set -euo pipefail

registry="${1:?usage: $0 <registry name> [local tag] [remote tag]}"
local_tag="${2:-teapartty-session:dev}"
remote_tag="${3:-$local_tag}"

az acr login --name "$registry"
docker tag "$local_tag" "$registry.azurecr.io/$remote_tag"
docker push "$registry.azurecr.io/$remote_tag"
