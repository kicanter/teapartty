# Monthly budget alerts for both resource groups, at 50%, 80%, and 100% of var.budget_amount.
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
    }
  }

  # The start date only matters on creation, and timestamp() would change it on every plan.
  lifecycle {
    ignore_changes = [time_period]
  }
}
