import { runWorker } from "../src/main/worker";
import { offlineAdapter } from "./providers";

runWorker(process.argv[2], [
  offlineAdapter("pi"),
  offlineAdapter("claude"),
  offlineAdapter("antigravity"),
]);
