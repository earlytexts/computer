/**
 * Stdio entry point for local testing with Claude Desktop.
 *
 * Starts the same MCP server as the HTTP build, but over stdio instead of
 * Streamable HTTP — allowing Claude Desktop (which only supports local stdio
 * servers) to connect directly.
 *
 * All startup messages go to stderr; stdout is reserved for the MCP protocol.
 *
 * Usage (Claude Desktop config):
 *   {
 *     "command": "deno",
 *     "args": ["run", "--allow-net", "--allow-read", "--allow-write", "--allow-env",
 *              "/path/to/computer/src/stdio.ts"]
 *   }
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { artefactsDir, corpusDir } from "./config.ts";
import { openComputer } from "./core/mod.ts";
import { denoIo } from "./core/io.ts";
import { createMcpServer } from "./mcp.ts";

// Startup logs go to stderr; stdout carries the MCP protocol.
const { computer } = await openComputer(
  denoIo,
  { corpusDir: corpusDir(), artefactsDir: artefactsDir() },
  console.error,
);

await createMcpServer(computer).connect(new StdioServerTransport());
