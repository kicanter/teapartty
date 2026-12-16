# Cosmos DB: the session registry. One document per session, which expires by its own TTL. Serverless, so it costs
# nothing idle. Key access is off (Entra ID only) and so is public network access (private endpoint only).
resource "azurerm_cosmosdb_account" "main" {
  name                          = "${local.unique}-db"
  resource_group_name           = azurerm_resource_group.app.name
  location                      = var.cosmos_location
  offer_type                    = "Standard"
  kind                          = "GlobalDocumentDB"
  local_authentication_enabled  = false
  public_network_access_enabled = false
  minimal_tls_version           = "Tls12"

  capabilities {
    name = "EnableServerless"
  }

  consistency_policy {
    consistency_level = "Session"
  }

  geo_location {
    location          = var.cosmos_location
    failover_priority = 0
  }
}

resource "azurerm_cosmosdb_sql_database" "main" {
  name                = var.name
  resource_group_name = azurerm_resource_group.app.name
  account_name        = azurerm_cosmosdb_account.main.name
}

resource "azurerm_cosmosdb_sql_container" "sessions" {
  name                = "sessions"
  resource_group_name = azurerm_resource_group.app.name
  account_name        = azurerm_cosmosdb_account.main.name
  database_name       = azurerm_cosmosdb_sql_database.main.name
  partition_key_paths = ["/id"]
  # -1: TTL is on with no default, so each document sets its own `ttl`.
  default_ttl = -1
}

resource "azurerm_private_endpoint" "cosmos" {
  name                = "pe-${var.name}-cosmos"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
  subnet_id           = azurerm_subnet.endpoints.id

  private_service_connection {
    name                           = "cosmos"
    private_connection_resource_id = azurerm_cosmosdb_account.main.id
    subresource_names              = ["Sql"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "cosmos"
    private_dns_zone_ids = [azurerm_private_dns_zone.zones["cosmos"].id]
  }
}
