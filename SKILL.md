---
name: zotero-reader-bridge
description: Use plain loopback HTTP to capture, read, search, or revisit passages in the owner's Zotero PDF, EPUB, or snapshot reader and to list stored attachment annotations when MCP is unavailable.
---

# Zotero Reader Bridge

## Connect and discover

Use the owner’s trusted Zotero listener on `127.0.0.1:23119` unless the owner configured a different loopback port. Every operation is a POST under `/reader-bridge/v1/`. Send UTF-8 JSON with the envelope `{"auth":"<token>","input":{}}`. Read the token from `~/Library/Application Support/zotero-reader-bridge/token` for each call. A client may override that path with `ZOTERO_READER_BRIDGE_TOKEN_FILE`.

Always send **`Content-Type: application/x-zotero-reader-bridge+json`**. Zotero logs request headers and can debug-log the token in an ordinary JSON or form body before rejecting that type. Keep the token out of URLs, command arguments, transcripts, and output. Disable redirects and proxies. Use a local client outside the browser.

This Python example discovers the installed operations and their input schemas. It keeps the token inside the process.

```python
import json
import os
import re
from http.client import HTTPConnection
from pathlib import Path

token_file = Path(os.environ.get("ZOTERO_READER_BRIDGE_TOKEN_FILE",
    "~/Library/Application Support/zotero-reader-bridge/token")).expanduser()

def call(operation, inputs):
    token = token_file.read_bytes().removesuffix(b"\n")
    if not re.fullmatch(rb"[0-9a-f]{64}", token):
        raise ValueError("TOKEN_UNAVAILABLE")
    body = json.dumps({"auth": token.decode("ascii"), "input": inputs}).encode("utf-8")
    conn = HTTPConnection("127.0.0.1", 23119, timeout=45)
    try:
        conn.request("POST", "/reader-bridge/v1/" + operation, body=body,
                     headers={"Content-Type": "application/x-zotero-reader-bridge+json"})
        reply = conn.getresponse()
        raw = reply.read()
        if reply.status != 200:
            try:
                error = json.loads(raw)["error"]
            except (ValueError, KeyError, TypeError):
                raise RuntimeError(f"HTTP_{reply.status}") from None
            raise RuntimeError(error["code"], error.get("details", {}))
        return json.loads(raw)
    finally:
        conn.close()

catalog = call("discovery", {})
print([(op["name"], op["inputSchema"]) for op in catalog["operations"]])
```

## Work with a passage

1. Use the discovered `list_tabs` operation to identify the reader if needed. Omit the target for the selected reader tab. In duplicate tabs, target the specific `tabID` and `readerInstanceID`.
2. Call `get_context`. For a current selection, keep the exact returned `selection.locator` and the source identity in memory. If the locator is null, the selection text can still be used, but a precise return needs a fresh locatable selection.
3. Call `read` with `{"mode":"passage","at":savedLocator}`, substituting the saved locator object. Use the marked anchor blocks and their neighbours for the explanation. For longer range reads, supply the returned cursor to continue.
4. When the owner asks to return, call `navigate` with `{"to":savedLocator}`. A visible `verified:"passage"` confirms the passage. A coarser value identifies only that unit. If verification is false or null, inspect `verifyNote` and capture context before considering another dispatch.
5. For a phrase lookup, call `search` with the document target and query. Use each result’s locator for navigation. Check coverage, failed units, precision, and occurrence numbers. A `stopReason:"size-budget"` response reached the 512 KiB budget. Report the `foundAtLeast` returned hits as a partial result (`complete:false`), or narrow the query. For stored annotations, call `get_annotations` with `target.attachment` from a prior source. This works with the document closed. Use a returned locator to revisit its position.

## Recover by error code

| Code | Action |
|---|---|
| `FORBIDDEN`, `AUTH_FAILED` | Confirm the listener and port belong to Zotero. Reread the private token and check Host and browser headers before retrying once. |
| `TOKEN_UNAVAILABLE` | Check the token path, owner, permissions, and plugin startup. In Zotero’s Run JavaScript window, the owner can tick **Run as async function** and run `await Zotero.ReaderBridge.rotateToken()`. |
| `INVALID_CONTENT_TYPE` | Set the exact bridge media type above. If a token was sent with a plain type, have the owner rotate it. |
| `INVALID_JSON`, `INVALID_INPUT`, `INPUT_TOO_LARGE` | Serialize the envelope again, check the discovered schema and error details, and keep the body within 256 KiB. |
| `NO_ACTIVE_READER`, `AMBIGUOUS_TARGET` | List tabs and pass an explicit tab or instance for the intended attachment. |
| `NOT_OPEN`, `NOT_LOADED` | Text requires a ready reader. If opening or switching is wanted, use focused navigation, then recapture context. |
| `ANNOTATIONS_UNAVAILABLE` | Zotero could not load any of the requested annotation records. Retry after the library is available. |
| `NOT_FOUND` | Check the attachment or annotation key and library ID. The record may have been deleted. |
| `TARGET_GONE`, `READER_CHANGED` | List tabs again and capture the new instance before issuing further reader-bound work. |
| `TARGET_MISMATCH`, `LOCATOR_DOCUMENT_MISMATCH` | Compare the target fields and saved attachment identity. Choose the matching document. |
| `LOCATOR_UNRESOLVED`, `NO_CURRENT_LOCATION`, `NO_CURRENT_SELECTION` | Capture a new visible location or ask the owner to select the passage again. |
| `PAGE_LABEL_NOT_FOUND`, `AMBIGUOUS_PAGE_LABEL` | Use a verified zero-based PDF page index. Duplicate labels may include candidate indices. |
| `NOT_DISPATCHED` | For `not-laid-out`, bring the intended tab into view when requested. For `native-error`, inspect current context before retrying. |
| `TEXT_UNAVAILABLE` | For `password`, have the owner unlock the file. For `no-text-layer` or `extract-failed`, report the affected page or use another readable unit. |
| `CAPABILITY_UNAVAILABLE` | Use the reported internal or hint. Reading Mode navigation needs Reading Mode off, and separate-window navigation needs a main-window tab. |
| `READER_TIMEOUT`, `DEADLINE_EXCEEDED` | Check readiness and narrow the operation. A successful partial search already contains its coverage. |
| `ZOTERO_NOT_REACHABLE`, `PLUGIN_NOT_AVAILABLE`, `TRANSPORT_ERROR`, `HTTP_<status>` | Check the trusted loopback listener, supported Zotero version, installed plugin, and discovery route. |
| `INTERNAL` | Report the operation, status, and redacted diagnostic. Keep document content and the token private. |
