package main

import (
	"context"
	"strings"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/to"
	"github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/containerinstance/armcontainerinstance/v2"
)

// Each session's daemon in its own Container Instances group, `session-<id>`, in the sessions resource group. The
// group has no IP address or ports: the daemon only connects out to Web PubSub. It pulls the session image with the
// session identity, which can do nothing but pull.
type containerSandboxes struct {
	groups        *armcontainerinstance.ContainerGroupsClient
	resourceGroup string
	location      string
	image         string // <registry>/<repository>:<tag>
	registry      string // <registry>.azurecr.io
	identity      string // resource id of the session identity
}

const containerGroupPrefix = "session-"

func newContainerSandboxes(subscriptionID string, credential azcore.TokenCredential, resourceGroup, location, image, registry, identity string) (*containerSandboxes, error) {
	groups, err := armcontainerinstance.NewContainerGroupsClient(subscriptionID, credential, nil)
	if err != nil {
		return nil, err
	}
	return &containerSandboxes{groups: groups, resourceGroup: resourceGroup, location: location, image: image, registry: registry, identity: identity}, nil
}

func (c *containerSandboxes) start(ctx context.Context, config sandboxConfig) error {
	group := armcontainerinstance.ContainerGroup{
		Location: to.Ptr(c.location),
		Tags:     map[string]*string{"teapartty-session": to.Ptr(config.sessionID)},
		Identity: &armcontainerinstance.ContainerGroupIdentity{
			Type:                   to.Ptr(armcontainerinstance.ResourceIdentityTypeUserAssigned),
			UserAssignedIdentities: map[string]*armcontainerinstance.UserAssignedIdentities{c.identity: {}},
		},
		Properties: &armcontainerinstance.ContainerGroupPropertiesProperties{
			OSType:        to.Ptr(armcontainerinstance.OperatingSystemTypesLinux),
			RestartPolicy: to.Ptr(armcontainerinstance.ContainerGroupRestartPolicyNever),
			ImageRegistryCredentials: []*armcontainerinstance.ImageRegistryCredential{
				{Server: to.Ptr(c.registry), Identity: to.Ptr(c.identity)},
			},
			Containers: []*armcontainerinstance.Container{{
				Name: to.Ptr("session"),
				Properties: &armcontainerinstance.ContainerProperties{
					Image: to.Ptr(c.image),
					Resources: &armcontainerinstance.ResourceRequirements{
						Requests: &armcontainerinstance.ResourceRequests{CPU: to.Ptr(1.0), MemoryInGB: to.Ptr(1.5)},
					},
					EnvironmentVariables: []*armcontainerinstance.EnvironmentVariable{
						// A secure value isn't shown by the Azure API or portal.
						{Name: to.Ptr("WEBPUBSUB_URL"), SecureValue: to.Ptr(config.webPubSubURL)},
						{Name: to.Ptr("SESSION_ID"), Value: to.Ptr(config.sessionID)},
						{Name: to.Ptr("HOST_USER_ID"), Value: to.Ptr(config.hostUserID)},
						{Name: to.Ptr("HOST_NAME"), Value: to.Ptr(config.hostName)},
					},
				},
			}},
		},
	}
	// Creating the group returns once Azure accepts it. The daemon connecting (the `connected` event) is what marks the
	// session active, so there's no need to wait for the container to start here.
	_, err := c.groups.BeginCreateOrUpdate(ctx, c.resourceGroup, containerGroupPrefix+config.sessionID, group, nil)
	return err
}

func (c *containerSandboxes) stop(ctx context.Context, sessionID string) error {
	_, err := c.groups.BeginDelete(ctx, c.resourceGroup, containerGroupPrefix+sessionID, nil)
	if statusCode(err) == 404 {
		return nil
	}
	return err
}

func (c *containerSandboxes) list(ctx context.Context) ([]sandboxInfo, error) {
	var infos []sandboxInfo
	pager := c.groups.NewListByResourceGroupPager(c.resourceGroup, nil)
	for pager.More() {
		page, err := pager.NextPage(ctx)
		if err != nil {
			return nil, err
		}
		for _, group := range page.Value {
			if group.Name == nil || !strings.HasPrefix(*group.Name, containerGroupPrefix) {
				continue
			}
			info := sandboxInfo{sessionID: strings.TrimPrefix(*group.Name, containerGroupPrefix)}
			if tag := group.Tags["teapartty-session"]; tag != nil && *tag != info.sessionID {
				continue
			}
			// The list doesn't include each group's instance view, so creation time comes from the session document and
			// the group's state from a Get.
			full, err := c.groups.Get(ctx, c.resourceGroup, *group.Name, nil)
			if err == nil && full.Properties != nil && full.Properties.InstanceView != nil && full.Properties.InstanceView.State != nil {
				state := *full.Properties.InstanceView.State
				info.finished = state == "Succeeded" || state == "Failed" || state == "Stopped"
			}
			infos = append(infos, info)
		}
	}
	return infos, nil
}
