#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { client, config } from "./client.js";
import { createServer } from "./mcp.js";
await createServer(client(config(process.env))).connect(new StdioServerTransport());
