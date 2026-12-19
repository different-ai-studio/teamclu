# Hangzhou dev daemon image verification

The [Hangzhou dev release job](../../../docs/release/hangzhou-dev.md#ops-mcp-and-daemon)
deploys the amuxd image to the isolated `teamclu-dev-amuxd` Argo application
after its GitOps PR passes CI. It verifies the loopback health probe and the
actual image digest of the Ready Pod.

Use the release job summary to find the image digest, GitOps PR and Argo
revision. For Desktop acceptance, use a Desktop candidate with its bundled
daemon built from the same source revision.
