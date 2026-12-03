variable "subscription_id" {
  description = "The Azure subscription to deploy into."
  type        = string
}

variable "location" {
  description = "Region for everything (East US has the Container Instances cores)."
  type        = string
  default     = "eastus"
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
  description = "The session image's repository and tag in the registry (see sandbox/push.sh)."
  type        = string
  default     = "teapartty-session:v1"
}

variable "web_pubsub_event_handler_url" {
  description = "The Functions endpoint that receives Web PubSub's disconnected events. Leave null until the Function App is deployed, then set it and apply again."
  type        = string
  default     = null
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
