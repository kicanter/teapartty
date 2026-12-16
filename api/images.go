package main

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// The image a session runs: "base" (the default: the shell and common tools), one of the prebuilt language images
// (sandbox/toolchains/install.sh), or a public Linux x86-64 image of the host's own, like "python:3.13" or
// "ghcr.io/owner/tools:1". The prebuilt ones are in our registry next to base, tagged with their names. An image of
// your own is imported into our registry first (aci.go), and the daemon runs in it from a copy of base's
// (/opt/teapartty).
const baseImage = "base"

var prebuiltImages = []string{baseImage, "python", "node", "bun", "go", "rust", "java", "cpp", "c", "odin", "zig",
	"swift", "ocaml"}

// A Docker image reference: an optional registry host (it has a dot, like ghcr.io), a repository path, and a tag or a
// digest. No registry ports and no uppercase, which our registry's repository names can't hold.
var (
	referenceComponent = `[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*`
	referencePattern   = regexp.MustCompile(`^(?:([a-z0-9-]+(?:\.[a-z0-9-]+)+)/)?(` + referenceComponent +
		`(?:/` + referenceComponent + `)*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@sha256:([0-9a-f]{64}))?$`)
)

const maxImageReferenceLength = 255

type imageReference struct {
	registry   string // docker.io when the reference names none
	repository string // library/<name> for Docker Hub's official images
	tag        string // latest when the reference has neither a tag nor a digest
	digest     string // the sha256, hex
}

func parseImageReference(text string) (imageReference, bool) {
	if len(text) > maxImageReferenceLength {
		return imageReference{}, false
	}
	match := referencePattern.FindStringSubmatch(text)
	if match == nil {
		return imageReference{}, false
	}
	reference := imageReference{registry: match[1], repository: match[2], tag: match[3], digest: match[4]}
	if reference.registry == "" {
		reference.registry = "docker.io"
	}
	if reference.registry == "docker.io" && !strings.Contains(reference.repository, "/") {
		reference.repository = "library/" + reference.repository
	}
	if reference.tag == "" && reference.digest == "" {
		reference.tag = "latest"
	}
	return reference, true
}

func (reference imageReference) String() string {
	return reference.registry + "/" + reference.source()
}

// The image within its registry, as importing names it.
func (reference imageReference) source() string {
	if reference.digest != "" {
		return reference.repository + "@sha256:" + reference.digest
	}
	return reference.repository + ":" + reference.tag
}

// Where it's imported to in our registry: under byo/, named after where it came from. A digest becomes the tag
// sha256-<digest>.
func (reference imageReference) importedAs() string {
	tag := reference.tag
	if reference.digest != "" {
		tag = "sha256-" + reference.digest
	}
	return "byo/" + reference.registry + "/" + reference.repository + ":" + tag
}

// The image a session was asked to run, in its canonical form: a prebuilt image's name, or a full reference to an
// image of the host's own (ownImage). Empty means base.
func normalizeImage(text string) (image string, ownImage bool, err error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return baseImage, false, nil
	}
	if slices.Contains(prebuiltImages, text) {
		return text, false, nil
	}
	reference, ok := parseImageReference(text)
	if !ok {
		return "", false, fmt.Errorf("%q isn't one of our images (%s) or an image reference like python:3.13 or "+
			"ghcr.io/owner/image:tag", text, strings.Join(prebuiltImages, ", "))
	}
	return reference.String(), true, nil
}

// An image of the host's own that couldn't be imported (it doesn't exist, isn't public, or took too long). Answered as
// the host's problem rather than ours.
type imageImportError struct {
	image string
	cause error
}

func (err *imageImportError) Error() string {
	return fmt.Sprintf("couldn't get the image %s: %v", err.image, err.cause)
}

func (err *imageImportError) Unwrap() error { return err.cause }
