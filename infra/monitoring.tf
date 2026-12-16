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

# Web PubSub's own logs: connections, its calls to our event handler (whether they reach the API and what it says), and
# messages (whether the control plane's pushes reach each connection).
resource "azurerm_monitor_diagnostic_setting" "web_pubsub" {
  name                       = "logs"
  target_resource_id         = azurerm_web_pubsub.main.id
  log_analytics_workspace_id = azurerm_log_analytics_workspace.main.id

  enabled_log {
    category = "ConnectivityLogs"
  }
  enabled_log {
    category = "HttpRequestLogs"
  }
  enabled_log {
    category = "MessagingLogs"
  }
}
