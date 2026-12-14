import { AntigravityAdapter } from "./session/antigravity";
import { ClaudeAdapter } from "./session/claude";
import { PiAdapter } from "./session/pi";
import { runWorker } from "./worker";

const profile = process.argv[2];
runWorker(profile, [new PiAdapter(profile), new ClaudeAdapter(profile), new AntigravityAdapter()]);
