import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // The Expo companion app is its own toolchain (Metro/Hermes, React Native
    // globals) — the Next.js lint config must not walk into it. It is
    // type-checked with `npm run typecheck` from inside mobile/ instead.
    "mobile/**",
    "tablet-mobile/**",
    // Mineazy Network is a self-contained application with its own ESLint
    // flat config, its own tsconfig and its own test runner. The root
    // Next.js lint config must not walk into it; it is linted with
    // `npm run lint` from inside mineazy-network/ instead.
    "mineazy-network/**",
  ]),
  // Standalone Node CLI scripts under scripts/ intentionally use CommonJS require().
  {
    files: ["scripts/**/*.js"],
    languageOptions: { sourceType: "commonjs" },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
]);

export default eslintConfig;
