terraform {
  required_version = ">= 1.9"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.81"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9"
    }
    azapi = {
      source  = "azure/azapi"
      version = "~> 2.0"
    }
  }
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
  # Storage and Cosmos DB have key-based access turned off, so the provider uses Entra ID for them too.
  storage_use_azuread = true
}

provider "azapi" {
  subscription_id = var.subscription_id
}
