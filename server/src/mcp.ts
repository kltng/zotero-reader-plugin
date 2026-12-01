import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { inputs } from "@zotero-reader-bridge/shared";
import type { client } from "./client.js";
export function createServer(call: ReturnType<typeof client>) {
  const mcp = new McpServer({ name: "zotero-reader-bridge", version: "0.3.2" });
  const workflow =
    "Save the selection locator returned by reader_get_context. Use reader_read({mode:'passage', at:locator}) and reader_navigate({to:locator}) with that saved locator.";
  for (const op of [
    "list_tabs",
    "get_context",
    "read",
    "navigate",
    "search",
    "get_annotations",
  ] as const) {
    mcp.registerTool(
      "reader_" + op,
      {
        description:
          {
            list_tabs: "List open reader tabs and separate reader windows. ",
            get_context:
              "Capture the current location and selection in the target reader or selected reader tab. ",
            search:
              "Find literal matches in a loaded reader. Pass a result locator to reader_navigate. ",
            get_annotations:
              "Read-only listing of stored annotations, including attachments without an open reader. ",
            read: "Read passage context, PDF pages, or an EPUB section. Continue a range with its cursor. ",
            navigate:
              "Navigate to a saved locator, PDF page or label, or annotation position. Set focus:false to keep the current tab. ",
          }[op] + workflow,
        inputSchema: inputs[op],
      },
      async (input: object) => {
        const result = await call(op, input);
        return {
          isError: "error" in result,
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      },
    );
  }
  return mcp;
}
