# The session image lives here. Session containers pull with the identity below.
resource "azurerm_container_registry" "main" {
  name                   = "${local.unique}acr"
  resource_group_name    = azurerm_resource_group.app.name
  location               = var.location
  sku                    = "Basic"
  admin_enabled          = false
  anonymous_pull_enabled = false
}

# Given to each session container group so it can pull the session image, and to nothing else.
resource "azurerm_user_assigned_identity" "sessions" {
  name                = "id-${var.name}-sessions"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
}

resource "azurerm_role_assignment" "sessions_pull" {
  scope                = azurerm_container_registry.main.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.sessions.principal_id
}
