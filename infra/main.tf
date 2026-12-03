data "azurerm_client_config" "current" {}

# Globally unique names (registry, Cosmos DB, storage, Web PubSub, Function App) get this suffix.
resource "random_string" "suffix" {
  length  = 5
  upper   = false
  special = false
}

locals {
  unique = "${var.name}${random_string.suffix.result}"
}

# Everything but the session containers.
resource "azurerm_resource_group" "app" {
  name     = "rg-${var.name}"
  location = var.location
}

# Only session containers, which Functions creates and deletes at runtime. Functions' rights are limited to this group.
resource "azurerm_resource_group" "sessions" {
  name     = "rg-${var.name}-sessions"
  location = var.location
}
