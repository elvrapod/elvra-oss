/**
 * An agent drives Elvra over MCP with an API key: check budget, rent a GPU, stop it, make an output.
 *
 *   ELVRA_KEY=elv_sk_… npx tsx examples/mcp-agent.ts
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const API = process.env.ELVRA_API ?? "http://localhost:8787";
if (!process.env.ELVRA_KEY) throw new Error("Set ELVRA_KEY to an API key from the dashboard (Agents & keys).");

const client = new Client({ name: "example-agent", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${API}/mcp`), { requestInit: { headers: { authorization: `Bearer ${process.env.ELVRA_KEY}` } } }));
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  if (r.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
};

const { tools } = await client.listTools();
console.log(`${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);
console.log("balance", await call("get_balance"));

const gpu = await call("rent_gpu", { vramGb: 24, name: "mcp-example" });
console.log(`rented ${gpu.gpu} (${gpu.creditsPerHour} credits/hr), status ${gpu.status}`);
let inst = gpu;
for (let i = 0; i < 30 && inst.status === "starting"; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  inst = await call("get_instance", { id: gpu.id });
}
console.log(`status ${inst.status} · ${inst.ssh ?? "no ssh yet"}`);
await new Promise((r) => setTimeout(r, 3000));
const ended = await call("end_instance", { id: gpu.id });
console.log(`stopped · billed ${ended.billedCredits} credits`);

const out = await call("make_output", { modelId: "p-video", prompt: "an agent made this", wait: true });
console.log(`output ${out.status} · ${out.credits} credits · ${out.fileUrl}`);
console.log("balance", await call("get_balance"));
await client.close();
