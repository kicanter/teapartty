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
    app="$(output function_app)"
    azure=(--subscription "$(output subscription_id)" --resource-group "$(output resource_group)" --name "$app")
    echo "Deploying the control plane to $app..."
    # Two messages from the Azure CLI aren't problems here, so they're left out:
    # - "Invalid version 1.0 for runtime custom": the CLI's own table of runtimes is out of date for custom handlers on
    #   Flex Consumption. The deploy goes ahead.
    # - "Failed to fetch host key": its health check reads the app's admin keys, which only works with key-based
    #   storage, and ours is identity-only. The CLI then exits with an error even though the deploy went through.
    # So the deploy counts as done when the app lists our functions afterwards.
    log=$(mktemp)
    trap 'rm -f "$log"' EXIT
    # Shown as it happens (the deploy takes a few minutes), and kept to look at afterwards.
    set +e
    az functionapp deployment source config-zip "${azure[@]}" --src build/api.zip 2>&1 | tee "$log" |
        grep --line-buffered -v -e "Invalid version 1.0 for runtime custom" -e "Failed to fetch host key"
    status=${PIPESTATUS[0]}
    set -e
    if [[ $status -ne 0 ]] && ! grep -q "Failed to fetch host key" "$log"; then
        echo "error: deploying the control plane failed (see above)" >&2
        exit 1
    fi
    functions=$(az functionapp function list "${azure[@]}" --query "[].name" -o tsv 2>/dev/null || true)
    if [[ $functions != *"/http"* || $functions != *"/cleanup"* ]]; then
        echo "error: the control plane deployed, but its functions (http, cleanup) aren't listed" >&2
        exit 1
    fi
    echo "Deployed the control plane (functions: http, cleanup)."
fi

if [[ $what == all || $what == site ]]; then
    [[ -f build/site/index.html ]] || { echo "error: build/site is missing, run make release site" >&2; exit 1; }
    echo "Deploying the page to https://$(output static_web_app_hostname)..."
    # The deployment token comes from Terraform's state and is passed in the environment, not on the command line.
    SWA_CLI_DEPLOYMENT_TOKEN="$(output static_web_app_deployment_token)" \
        npx --yes @azure/static-web-apps-cli@2.1.0 deploy build/site --env production
fi
