// Runs inside the built image: the real `claude auth login` must print an
// authorize URL the setup controller recognises. Needs no account.
import { createSetupController } from "/app/src/setup-login.js";
import * as pty from "/app/node_modules/node-pty/lib/index.js";

const controller = createSetupController({
  spawnPty: pty.spawn,
  credentialsHome: "/tmp/smoke-home",
  timeoutMs: 60_000,
});
await controller.start();
controller.reset();
console.log("ok: authorize URL found");
process.exit(0);
