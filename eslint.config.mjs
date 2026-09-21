import { defineConfig, globalIgnores } from "eslint/config";

// 根目录仅占位：真正的 lint 规则在各包内（如 apps/web/eslint.config.mjs），
// 根 `eslint .` 只用于兜住 scripts/ 等散文件的语法级检查
const eslintConfig = defineConfig([
  globalIgnores([
    "**/node_modules/**",
    "**/.next/**",
    "**/dist/**",
    "apps/**",
    "packages/**",
  ]),
]);

export default eslintConfig;
