// 直接从发布产物加载 Bee，不能回退到开发依赖里的 pi。只 import SDK 不会加载 WASM，
// 要跑一次 codemode 才能确认沙箱的 worker 和 quickjs.wasm 都能用。
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dist = process.argv[2]
  ? pathToFileURL(path.resolve(process.argv[2], "dist") + path.sep)
  : new URL("../dist/", import.meta.url);
const { piNodeProblem } = await import(new URL("pi-runtime.js", dist));

const problem = piNodeProblem();
if (problem) {
  if (process.argv[2]) throw new Error(problem);
  // superhive 仍支持用低于 Bee 最低版本的 Node 构建。发版 CI 用 Node 24。
  console.warn(`[check-bee-codemode] 跳过执行：${problem}`);
} else {
  const { createCodemodeExtension } = await import(new URL("vendor/pi/dist/bundle/index.js", dist));
  let codemode;
  createCodemodeExtension()({
    registerTool(tool) {
      if (tool.name === "codemode") codemode = tool;
    },
    getAllTools: () => [],
  });
  assert.ok(codemode, "内置 Bee 没有注册 codemode");
  const result = await codemode.execute(
    "check-bee-codemode",
    { code: "return 6 * 7" },
    AbortSignal.timeout(15_000),
  );
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.deepEqual(result.content.at(-1), { type: "text", text: "42" });
}
