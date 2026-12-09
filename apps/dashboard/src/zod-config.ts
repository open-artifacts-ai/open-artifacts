import { config } from "zod";

// Configure Zod before module-level schemas are constructed. Its JIT probes
// new Function even when the browser blocks it under the shell's script-src.
config({ jitless: true });
