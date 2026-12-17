# infra

Terraform for the Azure deployment, in East US by default (the Static Web App and Cosmos DB in East US 2, see
`static_web_app_location` and `cosmos_location`). Session containers aren't in here. Functions creates them at
runtime in `rg-teapartty-sessions`.

Cosmos DB and the Function App's storage have keys and public access off and are only reachable through private
endpoints. Web PubSub is public but takes signed tokens only. The Function App's identity can only manage container
groups in the sessions resource group, and import public images into the registry (for images of a host's own, under
`byo/`), not read or delete what's there.

Two app registrations exist only to be token audiences, since Entra ID won't issue a token addressed to a managed
identity:
- `teapartty-events`: Web PubSub's event handler calls the Function App with a token for it.
- `teapartty-budget`: at 100% of the budget, the action group's secure webhook calls `/api/v1/budget/alert` with a
  token for it (carrying its `ActionGroupsSecureWebhook` role), and the API pauses teapartty. Open sessions end and new
  ones are refused until an admin resumes it from the lobby. Admin is a Static Web Apps role: invite yourself with the
  `admin` role in the portal (Static Web App, Role management) or with
  `az staticwebapp users invite --roles admin ...`.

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
1. Publish the session images: `BUILD_HOST=<a Linux host with Docker> sandbox/publish.sh --all` (it builds the daemon
   there, then the images in Azure with ACR Tasks, several at once: base as `session_image` says,
   `teapartty-session:v1`, and the language images as `teapartty-session:<language>`. The registry and subscription
   come from Terraform). Name images instead of `--all` to build only those (`sandbox/publish.sh base python`).
2. Build the control plane and page (`make release site api-package PKG=client`, which works on macOS too), then deploy them with
   `scripts/deploy.sh`.
3. For the custom domain, set `custom_domain`, apply, then add the TXT record from
   `terraform output -raw custom_domain_validation_token` and an ALIAS to `terraform output -raw static_web_app_hostname`.

Sign-in is Static Web Apps' built-in Microsoft and GitHub login, so there's nothing to configure for it.

State is local and contains the Static Web App deployment token, so don't share it.

## Updating

Running sessions don't depend on what's deployed. Each one's daemon runs in its own container group with the image it
started with, and users reach it through Web PubSub, so redeploying the page or the control plane never touches them.
From the repo's root, after the tests pass and `devcontainer/run.sh make release site api-package`:
1. Control plane: `scripts/deploy.sh api`. The zip deploy restarts the Function App's instances, so expect a few
   seconds of failed or slow requests (Flex Consumption has no deployment slots). Nothing is lost: sessions are in
   Cosmos DB, pages retry, and the cleanup timer catches anything missed.
2. Page: `scripts/deploy.sh site`. Static Web Apps switches to the new files all at once. Open pages keep the old
   script until they reload. To try a change first, deploy to a preview environment instead (`--env staging` in
   `scripts/deploy.sh` instead of `--env production`) and test its URL.
3. Session images, only if the daemon or an image changed: `BUILD_HOST=... sandbox/publish.sh base` (or the language
   images that changed, or `--all` for a new daemon, since every image carries it). Only new sessions use them. To keep
   the old base for rolling back, set a new `session_image` tag in `terraform.tfvars` and apply first, then publish.
   Language images are tagged by name, so publishing replaces them.

Deploy the control plane before a page that needs its new endpoints. Keep the daemon and client compatible both ways,
since a session that's already running can pair an old daemon with a new page. To roll back, deploy the previous
`build/api.zip` or `build/site`, or set the previous image tag.

For Terraform changes, read the plan for anything that "must be replaced": replacing a resource deletes and recreates
it, which is downtime (and a new hostname for the Static Web App or Web PubSub). Changing settings updates in place.

## Load testing

`tests/load.ts --azure` connects synthetic viewers to Web PubSub directly, with client tokens it gets from the service
as you, so it needs no accounts. That takes Web PubSub Service Owner for your login, which Terraform grants only while
`allow_load_testing = true` (set it, apply, run the test, then set it back and apply). To have it start many sessions
itself (`--create`), also raise `max_hosted_sessions` for the run (each host gets 2), and set `TEAPARTTY_COOKIE` to
your `StaticWebAppsAuthCookie` from the browser. Messages are billed per recipient, so a big run costs a few dollars.

## Teardown

1. Clear out the sessions resource group. Terraform doesn't know about the session container groups (Functions creates
   them), and the provider won't delete a resource group that still has resources in it. Ending the sessions removes
   them within a minute. To check, and to delete any left over:
   ```sh
   az container list --subscription "<subscription name>" -g rg-teapartty-sessions -o table
   az container delete --subscription "<subscription name>" -g rg-teapartty-sessions -n <name> --yes
   ```
2. Destroy everything else, which deletes all its data (Cosmos DB, the registry's images):
   ```sh
   terraform plan -destroy -out destroy.tfplan   # check what it removes
   terraform apply destroy.tfplan
   ```

Deploying again afterwards starts from Usage above. Names get a new random suffix, so the Static Web App has a new
hostname and domain validation token (add the DNS records again), and the registry is empty (push the image again).

## Projected Cost

Roughly $1.25/day with Web PubSub on Free tier, $3/day on Standard tier. Most of it is the Static Web App (Standard),
the three private endpoints, and the registry. Cosmos DB and Functions cost almost nothing idle. Budget alerts email at
50, 80, and 100% of `budget_amount`, and 100% also pauses teapartty (above). Budgets are checked a few times a day, so
spending can pass the amount a little before the pause.

The registry is Basic (10 GB included). The language images are about 12 GB unpacked (Swift alone is 4.4 GB), less
as stored, plus images of hosts' own, so expect a few cents a month over. Images under `byo/` aren't cleaned up
automatically, so delete old ones now and then (`az acr repository list -n <registry>`, then
`az acr repository delete`). The lobby starts a session ahead of time while it's open (ended after 5 minutes
unclaimed), so each lobby visit costs a few minutes of a container.
