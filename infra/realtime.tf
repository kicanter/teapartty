# The realtime transport. Browsers and session containers connect to it from the internet with short-lived signed tokens
# that the Function App mints through Entra ID. Access keys are off.
resource "azurerm_web_pubsub" "main" {
  name                          = "${local.unique}-wps"
  resource_group_name           = azurerm_resource_group.app.name
  location                      = var.location
  sku                           = var.web_pubsub_sku
  capacity                      = 1
  local_auth_enabled            = false
  aad_auth_enabled              = true
  public_network_access_enabled = true

  identity {
    type = "SystemAssigned"
  }
}

# Only an audience: Web PubSub asks Entra ID for a token addressed to this app, and the Function App accepts event
# requests only with such a token from our Web PubSub (api/events.go). It has no secrets and no permissions. (A managed
# identity can't be the audience: Entra ID refuses to issue tokens addressed to one, AADSTS100040.)
data "azuread_client_config" "current" {}

resource "azuread_application" "events" {
  display_name     = "${var.name}-events"
  sign_in_audience = "AzureADMyOrg"
  owners           = [data.azuread_client_config.current.object_id]
}

# Tokens can only be issued for an app that has a service principal in the tenant.
resource "azuread_service_principal" "events" {
  client_id = azuread_application.events.client_id
  owners    = [data.azuread_client_config.current.object_id]
}

resource "azurerm_web_pubsub_hub" "main" {
  name                          = var.name
  web_pubsub_id                 = azurerm_web_pubsub.main.id
  anonymous_connections_enabled = false

  # Connects and disconnects go straight to the Function App (not through the Static Web App), which marks members
  # online or offline, tells the daemon who left, and ends the session when the daemon leaves.
  depends_on = [azuread_service_principal.events]

  event_handler {
    url_template  = "https://${azurerm_function_app_flex_consumption.api.default_hostname}/api/v1/events/{event}"
    system_events = ["connected", "disconnected"]
    auth {
      managed_identity_id = azuread_application.events.client_id
    }
  }
}
