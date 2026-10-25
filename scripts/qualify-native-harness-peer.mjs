import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
if (!process.argv[2]) throw new Error("Usage: node scripts/qualify-native-harness-peer.mjs <native-dir>");
const nativeRequire = createRequire(resolve(process.argv[2], "package.json"));
const load = (name) => import(pathToFileURL(nativeRequire.resolve(name)).href);
const { Context } = await load("@deepseek-ai/cordis");
const { HostConnectionService } = await load("@deepseek-ai/dsh-client-connection");
const { TypertGatewayService } = await load("@deepseek-ai/dsh-api-gateway");
const { TypertRegistry } = await load("@deepseek-ai/dsh-typert-registry");
const { TypertRemoteService, Remote } = await load("@deepseek-ai/dsh-typert-protocol");
import { modernHarnessApi } from "../plugin-src/host/modern-harness-api.mjs";
const ctx = new Context();
new TypertRegistry(ctx);
new HostConnectionService(ctx, [], {});
new TypertGatewayService(ctx, { websocketHeartbeatIntervalMs: 2e3, streamInboxBytes: 1048576 });
let seen = [];
class Workspace extends TypertRemoteService {
  constructor(ctx2) {
    super(ctx2, "workspace");
    for (const init of initializers) init.call(this);
  }
  *follow() {
    seen.push(this.ctx.invocation.peer);
    yield { type: "baseline", value: { workspaces: [] } };
  }
}
const initializers = [];
Remote({ mode: "stream" })(Workspace.prototype.follow, { kind: "method", name: "follow", static: false, private: false, addInitializer(fn) {
  initializers.push(fn);
} });
new Workspace(ctx);
class Session extends TypertRemoteService {
  constructor(ctx2) {
    super(ctx2, "session");
    for (const init of sessionInitializers) init.call(this);
  }
  list(_request) {
    seen.push(this.ctx.invocation.peer);
    return { sessions: [] };
  }
}
const sessionInitializers = [];
Remote(Session.prototype.list, { kind: "method", name: "list", static: false, private: false, addInitializer(fn) {
  sessionInitializers.push(fn);
} });
new Session(ctx);
await assert.rejects(ctx.typertGateway.stream({ namespace: "workspace", method: "follow", args: {} }), /signal/);
await assert.rejects(ctx.typertGateway.invoke({ namespace: "session", method: "list", args: { _request: {} } }), /signal/);
const api = modernHarnessApi(ctx);
const workspaces = await api.workspace.list({ rpcId: "w", payload: {} });
const sessions = await api.sessions.list({ rpcId: "s", payload: {} });
assert.deepEqual(workspaces.result, { ok: true, value: { workspaces: [] } });
assert.deepEqual(sessions.result, { ok: true, value: { sessions: [] } });
assert.equal(seen.length, 2);
assert.equal(seen[0], seen[1]);
assert.equal(seen[0].interactions, "none");
assert.equal(seen[0].signal.aborted, false);
await api.dispose();
assert.equal(seen[0].signal.aborted, true);
await assert.rejects(ctx.typertGateway.invoke({ namespace: "session", method: "list", args: { _request: {} }, peer: seen[0] }), { code: "gateway/peer-disposed" });
console.log("PASS native RC2: absent peer fails unary+stream; adapter Host-created peer succeeds unary+stream, shares lifetime, suppresses forwarded interactions, disposes and refuses reuse.");
await ctx.connection.browserPeer.dispose();
