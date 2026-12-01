function install() {}
async function startup({ rootURI, version }) {
  try {
    const bundleURL = rootURI + "bridge.js";
    Services.scriptloader.loadSubScript(bundleURL, this);
    await this.ReaderBridgeBundle.startup(version, bundleURL);
    return;
  } catch (error) {
    const code = error?.message;
    Zotero.logError(
      ["ROUTE_CONFLICT", "GLOBAL_CONFLICT", "UNSAFE_TOKEN_PATH"].includes(code)
        ? code
        : "READER_BRIDGE_STARTUP_FAILED",
    );
  }
  // Host logs thrown errors. Keep native exceptions, paths and input out of that log.
  throw new Error("READER_BRIDGE_STARTUP_FAILED");
}
function shutdown() {
  this.ReaderBridgeBundle?.shutdown();
  delete this.ReaderBridgeBundle;
}
function uninstall() {}
