# Hangzhou production image mirrors

Use **Publish a production mirror to Hangzhou ACR Enterprise** in the TeamClu
repository. The workflow accepts an entry in this directory's inventory, runs
only from protected main, and obtains a short-lived token from the dedicated
production mirror role. Leave verify_only enabled to check an already published
digest. Clear it to publish the reviewed entry.

The inventory records an exact Linux amd64 platform manifest, rather than a
mutable tag or a multi-platform index. For a new version, review the upstream
manifest, resolve the Linux amd64 child, and record its digest and qualified
source repository in a pull request. The initial entries use the existing
Hangzhou Personal archive by digest. Official upstream pins can be used
directly for new versions. The workflow checks both the manifest and image
configuration before it publishes and again when it reads back the private
Enterprise tag. It refuses to overwrite an existing conflicting digest tag.

Use the Enterprise VPC digest reference from image.json in the separately
reviewed GitOps change. It is the same digest as the approved inventory
manifest. For Crossplane Providers, package-manager access to the private
registry is separate from the kubelet's access to runtime image layers.

Private mirrors repository builds for Apps Internal Kong and Storage OSS
export candidate OCI artifacts. The production publisher does not run code
or build sources from that repository. Promote a separately reviewed digest
from an authorized artifact source.
