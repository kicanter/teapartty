# infra

Terraform for the Azure deployment, in East US by default. Session containers aren't in here. Functions creates them at
runtime in `rg-teapartty-sessions`.

Cosmos DB and the Function App's storage have keys and public access off and are only reachable through private
endpoints. Web PubSub is public but takes signed tokens only. The Function App's identity can only manage container
groups in the sessions resource group.

## Usage

Needs Terraform >= 1.9 and the Azure CLI.

```sh
az login
cp terraform.tfvars.example terraform.tfvars   # set subscription_id and budget_emails
az account show --subscription "<subscription name>" --query id -o tsv   # the subscription_id to use
terraform init
terraform plan -out plan.tfplan
terraform apply plan.tfplan
```

After the first apply, from the repo's root:
1. Build and push the session image: `sandbox/build.sh`, then
   `sandbox/push.sh "" teapartty-session:dev teapartty-session:v1` (the registry and subscription come from Terraform).
2. Build the control plane and page (`devcontainer/run.sh make release site api-package`), then deploy them with
   `scripts/deploy.sh`.
3. For the custom domain, set `custom_domain`, apply, then add the TXT record from
   `terraform output -raw custom_domain_validation_token` and an ALIAS to `terraform output -raw static_web_app_hostname`.

Sign-in is Static Web Apps' built-in Microsoft and GitHub login, so there's nothing to configure for it.

State is local and contains the Static Web App deployment token, so don't share it.

## Projected Cost

Roughly $1.25/day with Web PubSub on Free tier, $3/day on Standard tier. Most of it is the Static Web App (Standard),
the three private endpoints, and the registry. Cosmos DB and Functions cost almost nothing idle. Budget alerts email at
50, 80, and 100% of `budget_amount`.
