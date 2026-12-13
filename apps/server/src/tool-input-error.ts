/**
 * Agent 传错了参数：是调用方的问题，不是 Hive 的 bug。MCP 工具把原话作为 isError 结果告诉 Agent，
 * 不归档成故障单（见 hive-mcp.ts 的 toolError）。工具调到的底层函数校验调用方给的参数时也抛它
 */
export class ToolInputError extends Error {
  override name = "ToolInputError";
}
