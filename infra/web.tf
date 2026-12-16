# The page and wasm client, with built-in sign-in (Microsoft and GitHub for now) and the Function App linked as its /api
# backend. Standard plan, because linking a separately deployed Function App needs it.
resource "azurerm_static_web_app" "main" {
  name                = "${var.name}-web"
  resource_group_name = azurerm_resource_group.app.name
  location            = var.static_web_app_location
  sku_tier            = "Standard"
  sku_size            = "Standard"
}

resource "azurerm_static_web_app_function_app_registration" "api" {
  static_web_app_id = azurerm_static_web_app.main.id
  function_app_id   = azurerm_function_app_flex_consumption.api.id
}

# Azure validates the domain through a TXT record (see the custom_domain_validation_token output), then issues and
# renews the certificate itself.
resource "azurerm_static_web_app_custom_domain" "main" {
  count             = var.custom_domain == null ? 0 : 1
  static_web_app_id = azurerm_static_web_app.main.id
  domain_name       = var.custom_domain
  validation_type   = "dns-txt-token"
}
