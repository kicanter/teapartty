# Logs for the control plane: the Function App's own and our handler's output (requests, the cleanup timer, Web PubSub
# events), kept 30 days. Capped at 0.5 GB a day so a runaway log can't run up the bill (the first 5 GB a month are free).
resource "azurerm_log_analytics_workspace" "main" {
  name                = "log-${var.name}"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
  sku                 = "PerGB2018"
  retention_in_days   = 30
  daily_quota_gb      = 0.5
}

resource "azurerm_application_insights" "api" {
  name                = "appi-${var.name}"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
  workspace_id        = azurerm_log_analytics_workspace.main.id
  application_type    = "other"
}
