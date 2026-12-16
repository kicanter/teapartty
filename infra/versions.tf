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
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.0"
    }
  }
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
  # Storage and Cosmos DB have key-based access turned off, so the provider uses Entra ID for them too.
  storage_use_azuread = true
  # Besides the provider's default set: the Function App joins the virtual network through Microsoft.App, which a new
  # subscription doesn't have registered (creating the Function App then fails until it is).
  resource_providers_to_register = ["Microsoft.App"]
}

provider "azapi" {
  subscription_id = var.subscription_id
}

# For the app registration Web PubSub's event tokens are addressed to (realtime.tf). Uses the Azure CLI's login.
provider "azuread" {}
