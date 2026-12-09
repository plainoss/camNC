// Unused browser-only / native-CAD stubs aliased out of the MCP Worker bundle.
export default function unsupportedInMcpWorker() {
  throw new Error('This native CAD module is not available in the MCP host worker; use CadSandbox.');
}
export const init_planegcs_module = unsupportedInMcpWorker;
