package main

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/arm"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/runtime"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/to"
	"github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/containerinstance/armcontainerinstance/v2"
	"github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/containerregistry/armcontainerregistry/v2"
)

// Each session's daemon in its own Container Instances group, `session-<id>`, in the sessions resource group. The
// group has no IP address or ports: the daemon only connects out to Web PubSub. It pulls the session image with the
// session identity, which can do nothing but pull.
type containerSandboxes struct {
	groups        *armcontainerinstance.ContainerGroupsClient
	resourceGroup string
	location      string
	image         string // base: <registry>/<repository>:<tag>
	registry      string // <registry>.azurecr.io
	identity      string // resource id of the session identity
	// Importing images of the host's own into the registry. Nil when the registry's resource id isn't configured,
	// which turns them off.
	registries    *armcontainerregistry.RegistriesClient
	registryGroup string
	registryName  string
}

const containerGroupPrefix = "session-"

// How long importing an image of the host's own may take before the session fails to start. The import carries on in
// Azure, so trying again picks up most of what it already copied.
const imageImportTimeout = 150 * time.Second

// registryID, if set, is the registry's resource id, for importing images of the host's own.
func newContainerSandboxes(subscriptionID string, credential azcore.TokenCredential, resourceGroup, location, image, registry, identity, registryID string) (*containerSandboxes, error) {
	groups, err := armcontainerinstance.NewContainerGroupsClient(subscriptionID, credential, nil)
	if err != nil {
		return nil, err
	}
	sandboxes := &containerSandboxes{groups: groups, resourceGroup: resourceGroup, location: location, image: image, registry: registry, identity: identity}
	if registryID != "" {
		parsed, err := arm.ParseResourceID(registryID)
		if err != nil {
			return nil, err
		}
		sandboxes.registries, err = armcontainerregistry.NewRegistriesClient(parsed.SubscriptionID, credential, nil)
		if err != nil {
			return nil, err
		}
		sandboxes.registryGroup, sandboxes.registryName = parsed.ResourceGroupName, parsed.Name
	}
	return sandboxes, nil
}

// The image's reference in our registry: base's, a prebuilt one next to it (tagged with its name), or an image of the
// host's own, imported first.
func (c *containerSandboxes) resolveImage(ctx context.Context, config sandboxConfig) (string, error) {
	if !config.ownImage {
		if config.image == baseImage || config.image == "" {
			return c.image, nil
		}
		repository, _, _ := strings.Cut(c.image, ":")
		return repository + ":" + config.image, nil
	}
	if c.registries == nil {
		return "", &imageImportError{image: config.image, cause: errors.New("images of your own aren't set up here")}
	}
	reference, ok := parseImageReference(config.image)
	if !ok {
		return "", &imageImportError{image: config.image, cause: errors.New("not an image reference")}
	}
	ctx, cancel := context.WithTimeout(ctx, imageImportTimeout)
	defer cancel()
	// Force: a tag like latest may have moved since it was last imported.
	poller, err := c.registries.BeginImportImage(ctx, c.registryGroup, c.registryName, armcontainerregistry.ImportImageParameters{
		Source:     &armcontainerregistry.ImportSource{RegistryURI: to.Ptr(reference.registry), SourceImage: to.Ptr(reference.source())},
		TargetTags: []*string{to.Ptr(reference.importedAs())},
		Mode:       to.Ptr(armcontainerregistry.ImportModeForce),
	}, nil)
	if err == nil {
		_, err = poller.PollUntilDone(ctx, &runtime.PollUntilDoneOptions{Frequency: 2 * time.Second})
	}
	if err != nil {
		if ctx.Err() != nil {
			err = errors.New("it took too long to copy; try again in a minute")
		} else if code := statusCode(err); code >= 400 && code < 500 {
			err = errors.New("it doesn't exist or isn't public")
		}
		return "", &imageImportError{image: config.image, cause: err}
	}
	return c.registry + "/" + reference.importedAs(), nil
}

// What a container needs to run the daemon in an image of the host's own: base's copy of the daemon (/opt/teapartty),
// put in a shared volume by an init container, started through its own dynamic loader so the image's libc doesn't
// matter. The shell starts in /workspace, as whatever user the image runs as.
const (
	ownImageVolume = "teapartty"
	ownImageMount  = "/teapartty"
)

var ownImageCommand = []string{ownImageMount + "/lib/ld-linux-x86-64.so.2", "--library-path", ownImageMount + "/lib",
	ownImageMount + "/bin/teaparttyd"}

func (c *containerSandboxes) start(ctx context.Context, config sandboxConfig) error {
	image, err := c.resolveImage(ctx, config)
	if err != nil {
		return err
	}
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
					Image: to.Ptr(image),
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
	if config.ownImage {
		mount := []*armcontainerinstance.VolumeMount{{Name: to.Ptr(ownImageVolume), MountPath: to.Ptr(ownImageMount)}}
		properties := group.Properties
		properties.Volumes = []*armcontainerinstance.Volume{{Name: to.Ptr(ownImageVolume), EmptyDir: map[string]any{}}}
		properties.InitContainers = []*armcontainerinstance.InitContainerDefinition{{
			Name: to.Ptr("teapartty"),
			Properties: &armcontainerinstance.InitContainerPropertiesDefinition{
				Image:        to.Ptr(c.image),
				Command:      to.SliceOfPtrs("cp", "-a", "/opt/teapartty/.", ownImageMount+"/"),
				VolumeMounts: mount,
			},
		}}
		container := properties.Containers[0].Properties
		container.Command = to.SliceOfPtrs(ownImageCommand...)
		container.VolumeMounts = mount
		container.EnvironmentVariables = append(container.EnvironmentVariables,
			&armcontainerinstance.EnvironmentVariable{Name: to.Ptr("SESSION_DIR"), Value: to.Ptr("/workspace")},
			&armcontainerinstance.EnvironmentVariable{Name: to.Ptr("TEAPARTTY_CA_BUNDLE"), Value: to.Ptr(ownImageMount + "/ca-certificates.crt")})
	}
	// Creating the group returns once Azure accepts it. The daemon connecting (the `connected` event) is what marks the
	// session active, so there's no need to wait for the container to start here.
	_, err = c.groups.BeginCreateOrUpdate(ctx, c.resourceGroup, containerGroupPrefix+config.sessionID, group, nil)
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
