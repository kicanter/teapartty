# Monthly budget alerts for both resource groups, at 50%, 80%, and 100% of var.budget_amount. At 100% the action group
# below also calls the API, which pauses teapartty (api/budget.go).
resource "azurerm_consumption_budget_resource_group" "groups" {
  for_each = {
    app      = azurerm_resource_group.app.id
    sessions = azurerm_resource_group.sessions.id
  }
  name              = "budget-${var.name}-${each.key}"
  resource_group_id = each.value
  amount            = var.budget_amount
  time_grain        = "Monthly"

  time_period {
    start_date = formatdate("YYYY-MM-01'T'00:00:00Z", timestamp())
  }

  dynamic "notification" {
    for_each = [50, 80, 100]
    content {
      enabled        = true
      threshold      = notification.value
      operator       = "GreaterThanOrEqualTo"
      contact_emails = var.budget_emails
      contact_groups = notification.value == 100 ? [azurerm_monitor_action_group.budget.id] : []
    }
  }

  # The start date only matters on creation, and timestamp() would change it on every plan.
  lifecycle {
    ignore_changes = [time_period]
  }
}

# The pause: at 100%, Azure Monitor calls the API's budget alert endpoint as a secure webhook. Its calls carry an
# Entra ID token addressed to this app registration, with the app role below, which Azure Monitor's webhook service
# principal is assigned. The API accepts only such tokens (api/budget.go). Resuming is an admin's button in the lobby.
resource "azuread_application" "budget" {
  display_name     = "${var.name}-budget"
  sign_in_audience = "AzureADMyOrg"
  owners           = [data.azuread_client_config.current.object_id]

  app_role {
    allowed_member_types = ["Application"]
    description          = "Azure Monitor's secure webhooks"
    display_name         = "ActionGroupsSecureWebhook"
    id                   = "7a2f4c1e-8a3b-4f7d-9c2e-5b1d6e8f0a3c"
    value                = "ActionGroupsSecureWebhook"
    enabled              = true
  }
  # Set by azuread_application_identifier_uri below. Without this, every apply would remove it again.
  lifecycle {
    ignore_changes = [identifier_uris]
  }
}

resource "azuread_application_identifier_uri" "budget" {
  application_id = azuread_application.budget.id
  identifier_uri = "api://${azuread_application.budget.client_id}"
}

resource "azuread_service_principal" "budget" {
  client_id = azuread_application.budget.client_id
  owners    = [data.azuread_client_config.current.object_id]
}

# Azure Monitor's webhook caller, a Microsoft app that's the same in every tenant ("AzNS AAD Webhook"). It's already
# in the directory and isn't ours to manage, so it's only looked up.
data "azuread_service_principal" "azure_monitor_webhook" {
  client_id = "461e8683-5575-4561-ac7f-899cc907d62a"
}

resource "azuread_app_role_assignment" "azure_monitor_webhook" {
  app_role_id         = "7a2f4c1e-8a3b-4f7d-9c2e-5b1d6e8f0a3c"
  principal_object_id = data.azuread_service_principal.azure_monitor_webhook.object_id
  resource_object_id  = azuread_service_principal.budget.object_id
}

resource "azurerm_monitor_action_group" "budget" {
  name                = "ag-${var.name}-budget"
  resource_group_name = azurerm_resource_group.app.name
  short_name          = "tpbudget"

  webhook_receiver {
    name                    = "pause"
    service_uri             = "https://${azurerm_function_app_flex_consumption.api.default_hostname}/api/v1/budget/alert"
    use_common_alert_schema = true
    aad_auth {
      object_id      = azuread_application.budget.object_id
      identifier_uri = azuread_application_identifier_uri.budget.identifier_uri
      tenant_id      = data.azurerm_client_config.current.tenant_id
    }
  }

  depends_on = [azuread_app_role_assignment.azure_monitor_webhook]
}
