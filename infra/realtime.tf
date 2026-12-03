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

resource "azurerm_web_pubsub_hub" "main" {
  name                          = var.name
  web_pubsub_id                 = azurerm_web_pubsub.main.id
  anonymous_connections_enabled = false

  # Disconnects go to the Function App, which tells the session's daemon who left. Web PubSub signs each request with
  # its managed identity so the handler can tell it's really the service.
  dynamic "event_handler" {
    for_each = var.web_pubsub_event_handler_url == null ? [] : [var.web_pubsub_event_handler_url]
    content {
      url_template  = event_handler.value
      system_events = ["disconnected"]
      auth {
        managed_identity_id = azurerm_web_pubsub.main.identity[0].principal_id
      }
    }
  }
}
