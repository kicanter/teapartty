# Azure Functions: a Go custom handler on Flex Consumption. It reaches Cosmos DB and its own storage through the private
# network.

# The Function App's own storage (deployment package, host keys, timer leases). Keys and public network access are off.
resource "azurerm_storage_account" "functions" {
  name                            = "${local.unique}fn"
  resource_group_name             = azurerm_resource_group.app.name
  location                        = var.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  min_tls_version                 = "TLS1_2"
  shared_access_key_enabled       = false
  default_to_oauth_authentication = true
  public_network_access_enabled   = false
  allow_nested_items_to_be_public = false
}

resource "azurerm_storage_container" "deployments" {
  name                  = "deployments"
  storage_account_id    = azurerm_storage_account.functions.id
  container_access_type = "private"
}

resource "azurerm_private_endpoint" "storage" {
  for_each            = toset(["blob", "queue"])
  name                = "pe-${var.name}-${each.key}"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
  subnet_id           = azurerm_subnet.endpoints.id

  private_service_connection {
    name                           = each.key
    private_connection_resource_id = azurerm_storage_account.functions.id
    subresource_names              = [each.key]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = each.key
    private_dns_zone_ids = [azurerm_private_dns_zone.zones[each.key].id]
  }
}

resource "azurerm_service_plan" "functions" {
  name                = "plan-${var.name}"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
  os_type             = "Linux"
  sku_name            = "FC1"
}

resource "azurerm_function_app_flex_consumption" "api" {
  name                = "${local.unique}-api"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.location
  service_plan_id     = azurerm_service_plan.functions.id

  runtime_name    = "custom"
  runtime_version = "1.0"

  storage_container_type      = "blobContainer"
  storage_container_endpoint  = "${azurerm_storage_account.functions.primary_blob_endpoint}${azurerm_storage_container.deployments.name}"
  storage_authentication_type = "SystemAssignedIdentity"

  virtual_network_subnet_id = azurerm_subnet.functions.id
  https_only                = true
  maximum_instance_count    = 40
  instance_memory_in_mb     = 512

  identity {
    type = "SystemAssigned"
  }

  # What the Go handler reads. No secrets, every service is reached with the app's managed identity.
  app_settings = {
    # The provider adds AzureWebJobsStorage and DEPLOYMENT_STORAGE_CONNECTION_STRING as connection strings with the
    # account key, and a connection string wins over the identity settings below. Key access is off, so the runtime then
    # fails every storage call (403): no trigger sync, so no cleanup timer. Empty, they're ignored.
    AzureWebJobsStorage                  = ""
    DEPLOYMENT_STORAGE_CONNECTION_STRING = ""
    AzureWebJobsStorage__accountName     = azurerm_storage_account.functions.name
    AzureWebJobsStorage__credential      = "managedidentity"
    COSMOS_ENDPOINT                      = azurerm_cosmosdb_account.main.endpoint
    COSMOS_DATABASE                      = azurerm_cosmosdb_sql_database.main.name
    COSMOS_CONTAINER                     = azurerm_cosmosdb_sql_container.sessions.name
    WEBPUBSUB_ENDPOINT                   = "https://${azurerm_web_pubsub.main.hostname}"
    WEBPUBSUB_HUB                        = var.name # the hub's name (not a reference: the hub depends on this app)
    SUBSCRIPTION_ID                      = data.azurerm_client_config.current.subscription_id
    SESSIONS_RESOURCE_GROUP              = azurerm_resource_group.sessions.name
    SESSIONS_LOCATION                    = var.location
    SESSION_IMAGE                        = "${azurerm_container_registry.main.login_server}/${var.session_image}"
    SESSION_REGISTRY                     = azurerm_container_registry.main.login_server
    SESSION_IDENTITY_ID                  = azurerm_user_assigned_identity.sessions.id
    REGISTRY_ID                          = azurerm_container_registry.main.id # importing images of a host's own
    MAX_HOSTED_SESSIONS                  = tostring(var.max_hosted_sessions)
    TENANT_ID                            = data.azurerm_client_config.current.tenant_id
    EVENTS_AUDIENCE                      = azuread_application.events.client_id
    BUDGET_AUDIENCE                      = azuread_application.budget.client_id
    EVENTS_CALLER_OBJECT_ID              = azurerm_web_pubsub.main.identity[0].principal_id
  }

  site_config {
    # Where the app's logs go (monitoring.tf).
    application_insights_connection_string = azurerm_application_insights.api.connection_string
  }

  # Linking the app to the Static Web App (web.tf) makes Azure add an auth configuration so only the Static Web App can
  # call it. Terraform doesn't manage that setting, so it mustn't remove it.
  lifecycle {
    ignore_changes = [auth_settings_v2]
  }

  depends_on = [azurerm_private_endpoint.storage]
}

locals {
  api_principal_id = azurerm_function_app_flex_consumption.api.identity[0].principal_id
}

# Its own storage, through Entra ID.
resource "azurerm_role_assignment" "api_blob" {
  scope                = azurerm_storage_account.functions.id
  role_definition_name = "Storage Blob Data Owner"
  principal_id         = local.api_principal_id
}

resource "azurerm_role_assignment" "api_queue" {
  scope                = azurerm_storage_account.functions.id
  role_definition_name = "Storage Queue Data Contributor"
  principal_id         = local.api_principal_id
}

# Creating and deleting session container groups, and nothing else, only in the sessions resource group.
resource "azurerm_role_definition" "session_manager" {
  name        = "${var.name} session manager"
  scope       = azurerm_resource_group.sessions.id
  description = "Create, read, and delete Container Instances groups for teapartty sessions."

  permissions {
    actions = ["Microsoft.ContainerInstance/containerGroups/*"]
  }

  assignable_scopes = [azurerm_resource_group.sessions.id]
}

resource "azurerm_role_assignment" "api_sessions" {
  scope              = azurerm_resource_group.sessions.id
  role_definition_id = azurerm_role_definition.session_manager.role_definition_resource_id
  principal_id       = local.api_principal_id
}

# Importing public images a host asks for (images of their own) into the registry, under byo/, and nothing else: it
# can't read or delete what's there. Importing can write any tag, so the API picks the target itself (api/images.go).
resource "azurerm_role_definition" "image_importer" {
  name        = "${var.name} image importer"
  scope       = azurerm_container_registry.main.id
  description = "Import public images into the teapartty registry for sessions."

  permissions {
    actions = [
      "Microsoft.ContainerRegistry/registries/read",
      "Microsoft.ContainerRegistry/registries/importImage/action",
      "Microsoft.ContainerRegistry/registries/operationStatuses/read",
    ]
  }

  assignable_scopes = [azurerm_container_registry.main.id]
}

resource "azurerm_role_assignment" "api_image_import" {
  scope              = azurerm_container_registry.main.id
  role_definition_id = azurerm_role_definition.image_importer.role_definition_resource_id
  principal_id       = local.api_principal_id
}

# Attaching the session identity to the container groups it creates.
resource "azurerm_role_assignment" "api_session_identity" {
  scope                = azurerm_user_assigned_identity.sessions.id
  role_definition_name = "Managed Identity Operator"
  principal_id         = local.api_principal_id
}

# Minting Web PubSub tokens and sending to groups.
resource "azurerm_role_assignment" "api_web_pubsub" {
  scope                = azurerm_web_pubsub.main.id
  role_definition_name = "Web PubSub Service Owner"
  principal_id         = local.api_principal_id
}

# For load tests against Azure (tests/load.ts), only while allow_load_testing is on: whoever runs Terraform can get
# Web PubSub client tokens, to connect synthetic viewers without accounts.
resource "azurerm_role_assignment" "load_testing" {
  count                = var.allow_load_testing ? 1 : 0
  scope                = azurerm_web_pubsub.main.id
  role_definition_name = "Web PubSub Service Owner"
  principal_id         = data.azurerm_client_config.current.object_id
}

# Reading and writing session documents (Cosmos DB's data-plane role: Built-in Data Contributor).
resource "azurerm_cosmosdb_sql_role_assignment" "api" {
  resource_group_name = azurerm_resource_group.app.name
  account_name        = azurerm_cosmosdb_account.main.name
  role_definition_id  = "${azurerm_cosmosdb_account.main.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002"
  principal_id        = local.api_principal_id
  scope               = azurerm_cosmosdb_account.main.id
}

# Linking the app to the Static Web App makes it accept only requests through the Static Web App. Web PubSub's events
# come straight to the app, so their paths are excluded, and api/events.go checks their Entra token itself. This
# patches only that setting on the auth configuration the link creates.
resource "azapi_update_resource" "api_events_auth" {
  type      = "Microsoft.Web/sites/config@2024-04-01"
  name      = "authsettingsV2"
  parent_id = azurerm_function_app_flex_consumption.api.id

  body = {
    properties = {
      globalValidation = {
        # Web PubSub's events, and its abuse protection handshake (an OPTIONS to the same URL template with "validate" as
        # the event), which it has to pass before it sends any events at all.
        # And Azure Monitor's budget alerts, which also come straight here and carry their own token (api/budget.go).
        excludedPaths = ["/api/v1/events/connected", "/api/v1/events/disconnected", "/api/v1/events/validate", "/api/v1/budget/alert"]
      }
    }
  }

  depends_on = [azurerm_static_web_app_function_app_registration.api]
}
