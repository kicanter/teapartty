#!/usr/bin/env bash

# Deploys the control plane and the page to the Azure resources from infra/. Run it on your machine with the Azure CLI
# logged in, after `terraform apply` and after building them (in the dev container: `make release site api-package`).
#   scripts/deploy.sh          both
#   scripts/deploy.sh api      only the Function App (build/api.zip)
#   scripts/deploy.sh site     only the Static Web App (build/site)

set -euo pipefail
cd "$(dirname "$0")/.."

what="${1:-all}"
output() { terraform -chdir=infra output -raw "$1"; }

if [[ $what == all || $what == api ]]; then
    [[ -f build/api.zip ]] || { echo "error: build/api.zip is missing, run make api-package" >&2; exit 1; }
    echo "Deploying the control plane to $(output function_app)..."
    az functionapp deployment source config-zip --subscription "$(output subscription_id)" \
        --resource-group "$(output resource_group)" --name "$(output function_app)" --src build/api.zip
fi

if [[ $what == all || $what == site ]]; then
    [[ -f build/site/index.html ]] || { echo "error: build/site is missing, run make release site" >&2; exit 1; }
    echo "Deploying the page to https://$(output static_web_app_hostname)..."
    # The deployment token comes from Terraform's state and is passed in the environment, not on the command line.
    SWA_CLI_DEPLOYMENT_TOKEN="$(output static_web_app_deployment_token)" \
        npx --yes @azure/static-web-apps-cli@2.1.0 deploy build/site --env production
fi
