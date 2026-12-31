import { pullRequest } from "./github";
import { AntigravityAdapter } from "./session/antigravity";
import { ClaudeAdapter } from "./session/claude";
import { PiAdapter } from "./session/pi";
import { runWorker } from "./worker";

const profile = process.argv[2];
const adapters = [new PiAdapter(profile), new ClaudeAdapter(profile), new AntigravityAdapter()];
runWorker(profile, adapters, { mergeEvery: 5 * 60_000, pullRequest });
