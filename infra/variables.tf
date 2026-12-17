variable "subscription_id" {
  description = "The Azure subscription to deploy into."
  type        = string
}

variable "location" {
  description = "Region for everything but the Static Web App and Cosmos DB (East US has the Container Instances cores)."
  type        = string
  default     = "eastus"
}

variable "static_web_app_location" {
  description = "Region for the Static Web App's settings (it isn't offered in East US). The page itself is served from Azure's global edge either way."
  type        = string
  default     = "eastus2"
}

variable "cosmos_location" {
  description = "Region for Cosmos DB (East US often has no capacity for new accounts). Its private endpoint stays in the app's network."
  type        = string
  default     = "eastus2"
}

variable "name" {
  description = "Prefix for resource names. Globally unique names also get a random suffix."
  type        = string
  default     = "teapartty"
}

variable "web_pubsub_sku" {
  description = "Free_F1 for testing (20 connections, 20k messages a day), Standard_S1 for the demo."
  type        = string
  default     = "Free_F1"
}

variable "session_image" {
  description = "The session image's repository and tag in the registry (see sandbox/publish.sh)."
  type        = string
  default     = "teapartty-session:v1"
}

variable "custom_domain" {
  description = "Custom domain for the Static Web App (e.g. teapartty.app). Leave null until the DNS records can be added."
  type        = string
  default     = null
}

variable "budget_amount" {
  description = "Monthly budget per resource group, in the billing currency."
  type        = number
  default     = 50
}

variable "budget_emails" {
  description = "Who gets the budget alerts."
  type        = list(string)
}

variable "allow_load_testing" {
  description = "Let the identity running Terraform get Web PubSub client tokens, for tests/load.ts against Azure. Turn it off again afterwards."
  type        = bool
  default     = false
}

variable "max_hosted_sessions" {
  description = "Sessions one person can host at once. Raise it only for a load test (tests/load.ts --create)."
  type        = number
  default     = 2
}
