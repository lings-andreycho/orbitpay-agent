import { startServer } from "./server.js";
import { runAgent } from "./agent.js";
const srv = await startServer(4021);
await runAgent();
console.log("Dashboard: http://localhost:4021 (Ctrl+C to stop)");
