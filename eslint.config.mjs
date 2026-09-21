import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

// 根 lint 覆盖 apps/api、apps/worker、packages、scripts；
// apps/web 有自己的 eslint-config-next 配置（经 pnpm --filter @luminaflow/web lint 执行）
const eslintConfig = defineConfig([
  globalIgnores([
    "**/node_modules/**",
    "**/.next/**",
    "**/dist/**",
    ".local-redis/**",
    "apps/web/**",
  ]),
  {
    files: ["apps/api/**/*.ts", "apps/worker/**/*.ts", "packages/**/*.ts"],
    extends: [tseslint.configs.recommended],
    rules: {
      // 与现有代码风格对齐：允许下划线前缀的显式未使用变量
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          ignoreRestSiblings: true, // 解构剔除字段的惯用法不算未使用
        },
      ],
    },
  },
  { files: ["scripts/**/*.mjs"], languageOptions: { ecmaVersion: 2022 } },
]);

export default eslintConfig;
