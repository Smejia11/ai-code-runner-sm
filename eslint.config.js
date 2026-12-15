import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "coverage/", "node_modules/", "bench/node_modules/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // El orquestador nunca ejecuta código por su cuenta: todo pasa por run().
  {
    files: ["src/agent/**/*.ts", "src/agent.ts"],
    rules: {
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-restricted-imports": [
        "error",
        {
          paths: ["child_process", "node:child_process", "vm", "node:vm", "worker_threads", "node:worker_threads", "cluster", "node:cluster"].map((name) => ({
            name,
            message: "src/agent no ejecuta código: usa run() con un sandbox.",
          })),
        },
      ],
    },
  },
  {
    files: ["test/**/*.mjs", "examples/**/*.mjs", "bench/**/*.mjs", "scripts/**/*.js", "eslint.config.js"],
    languageOptions: { globals: { process: "readonly", console: "readonly", fetch: "readonly", AbortSignal: "readonly", AbortController: "readonly", Buffer: "readonly", setTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", URL: "readonly", performance: "readonly" } },
  },
);
