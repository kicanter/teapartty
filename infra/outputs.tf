output "subscription_id" {
  description = "For the deploy scripts, so they never use the Azure CLI's default subscription."
  value       = data.azurerm_client_config.current.subscription_id
}

output "resource_group" {
  value = azurerm_resource_group.app.name
}

output "sessions_resource_group" {
  value = azurerm_resource_group.sessions.name
}

output "registry" {
  description = "For sandbox/publish.sh."
  value       = azurerm_container_registry.main.name
}

output "function_app" {
  value = azurerm_function_app_flex_consumption.api.name
}

output "function_app_hostname" {
  value = azurerm_function_app_flex_consumption.api.default_hostname
}

output "web_pubsub_hostname" {
  value = azurerm_web_pubsub.main.hostname
}

output "static_web_app_hostname" {
  description = "The default URL, and the ALIAS (or CNAME) target for the custom domain."
  value       = azurerm_static_web_app.main.default_host_name
}

output "static_web_app_deployment_token" {
  description = "For deploying the page (e.g. with the Static Web Apps CLI)."
  value       = azurerm_static_web_app.main.api_key
  sensitive   = true
}

output "custom_domain_validation_token" {
  description = "Add as a TXT record on the custom domain."
  value       = one(azurerm_static_web_app_custom_domain.main[*].validation_token)
  sensitive   = true
}

output "session_image" {
  description = "The base session image's repository and tag in the registry (for sandbox/publish.sh)."
  value       = var.session_image
}
