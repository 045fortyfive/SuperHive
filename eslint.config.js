import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      "**/.astro/**",
      ".claude/**",
      "**/.superhive-dev/**",
      "output/**",
      "packages/superhive/web/**",
      // 桌面端的组装目录、打包产物和测试报告
      "apps/desktop/.stage/**",
      "apps/desktop/out/**",
      "apps/desktop/test-results/**",
      "apps/desktop/playwright-report/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Electron Forge 配置等 CommonJS 脚本
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs", globals: { ...globals.node } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["**/*.{ts,tsx,mjs}"],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // 网页的表单控件规范（docs/development.md「组件规范」）：下拉、文字输入一律用统一组件，不写原生控件
    files: ["apps/web/src/**/*.tsx"],
    ignores: ["apps/web/src/**/*.test.tsx", "apps/web/src/input.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: 'JSXOpeningElement[name.name="select"]',
          message:
            "不要写原生 <select>：用 select.tsx 的 <Select>（超过 8 项自动带过滤框，能自定义值的加 allowCustom）。规范见 docs/development.md「组件规范」。",
        },
        {
          selector: 'JSXOpeningElement[name.name="textarea"]',
          message:
            "不要写原生 <textarea>：用 input.tsx 的 <TextArea>（和输入框同一个方框，size 跟按钮对齐）。规范见 docs/development.md「组件规范」。",
        },
        {
          selector:
            'JSXOpeningElement[name.name="input"]:not(:has(JSXAttribute[name.name="type"] > Literal[value=/^(checkbox|radio|range|file|hidden|color)$/]))',
          message:
            "不要写原生的文字输入框 <input>：用 input.tsx 的 <Input>（type 支持 text / password / search / url / email / number / tel，前后缀、出错、清除都有）；只读展示打码的值用 <ReadonlyValue>。复选框、单选、滑块、文件选择照常写原生 <input type=…>。规范见 docs/development.md「组件规范」。",
        },
      ],
    },
  },
);
