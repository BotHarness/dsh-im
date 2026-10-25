# Native RC2 Peer qualification (#434)

The provider source pinned at `beaed4a6dabb583654d28fb09298716267039b4a`
omits the Peer in direct Gateway calls. RC2 reads `request.peer.signal` before
resolving the endpoint, so changing to endpoint-string arguments is not a fix.
This backports the Peer lifecycle part of upstream
`50dcd273ea808cc0a74d4b62846783a15af01f87`.

## Repeat locally

Use an empty temporary directory (`<native-dir>`) outside the provider checkout:

```sh
npm install --prefix <native-dir> --ignore-scripts --no-audit --no-fund @deepseek-ai/dsh-api-gateway@0.2.1-rc.2 @deepseek-ai/dsh-client-connection@0.2.1-rc.2 @deepseek-ai/dsh-typert-registry@0.2.1-rc.2
node scripts/qualify-native-harness-peer.mjs <native-dir>
node --test test/host-harness-peer.test.mjs test/host-modern-harness-api.test.mjs
```

The optional native script uses the real RC2 Cordis Context, Host Connection,
Registry, Gateway and Host-created Peer. Two small application-owned services
supply unary and stream results through the native Remote registration seam.
It proves missing Peer failure, successful adapter calls, shared Peer identity,
`interactions: none`, disposal and native refusal of a disposed Peer. It opens no
HTTP listener and accesses no credentials, model, production receiver or IM.

The regular tests cover all 14 public channel clients and unloading/reloading,
and preserve the request format on older Hosts without `createPeer`.

This qualifies the in-process native contract, **not** a real QQ delivery or a
complete live DSH Profile. The pre-existing local `host.describe` readiness
response is unchanged; readiness semantics deserve separate investigation.
