// Lista blanca de dependencias: nombres inventados o parecidos no pasan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDependencies, main } from "../scripts/check-dependencies.js";

const allowlist = { packages: { eslint: { repository: "https://github.com/eslint/eslint", reason: "Linter." } } };
const lockEntry = { resolved: "https://registry.npmjs.org/eslint/-/eslint-10.1.0.tgz", integrity: "sha512-AAAA" };
const lock = { lockfileVersion: 3, packages: { "": {}, "node_modules/eslint": lockEntry } };
const pkg = { devDependencies: { eslint: "^10.1.0" } };
const errorsFor = (overrides) => checkDependencies({ pkg, lock, allowlist, ...overrides });

test("el propio repositorio pasa", () => {
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(main(join(dirname(fileURLToPath(import.meta.url)), "..")), 0);
  } finally {
    console.log = log;
  }
});

test("un paquete aprobado del registry pasa", () => {
  assert.deepEqual(errorsFor({}), []);
});

test("rechaza un paquete que no está en la lista blanca (p. ej. alucinado por una IA)", () => {
  const errors = errorsFor({ pkg: { devDependencies: { eslint: "^10.1.0", "eslint-hallucinated": "^1.0.0" } } });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /"eslint-hallucinated" \(devDependencies\) no está en/);
});

test("rechaza una peer dependency no aprobada", () => {
  const errors = errorsFor({ pkg: { ...pkg, peerDependencies: { lookalike: ">=1" } } });
  assert.match(errors.join("\n"), /"lookalike" \(peerDependencies\) no está en/);
});

test("rechaza dependencias de runtime, aunque estén aprobadas", () => {
  for (const field of ["dependencies", "optionalDependencies"]) {
    assert.match(errorsFor({ pkg: { ...pkg, [field]: { eslint: "^10.1.0" } } }).join("\n"), new RegExp(`"${field}" debe quedar vacío`));
  }
  assert.match(errorsFor({ pkg: { ...pkg, bundleDependencies: ["eslint"] } }).join("\n"), /"bundleDependencies" debe quedar vacío/);
});

test("rechaza alias, git, URLs y rutas locales detrás de un nombre aprobado", () => {
  for (const spec of ["npm:other-package@^1.0.0", "github:someone/eslint", "someone/eslint", "git+https://example.com/eslint.git", "https://example.com/eslint.tgz", "file:../eslint"]) {
    assert.match(errorsFor({ pkg: { devDependencies: { eslint: spec } } }).join("\n"), /rango de versión del registry/, spec);
  }
});

test("acepta rangos de versión normales", () => {
  for (const spec of ["10.1.0", "^10.1.0", "~10.1.0", ">=10.0.0 <11", "^9 || ^10", "*", "latest"]) {
    assert.deepEqual(errorsFor({ pkg: { devDependencies: { eslint: spec } } }), [], spec);
  }
});

test("exige repositorio https y motivo, y quitar lo que no se usa", () => {
  const bad = { packages: { eslint: { repository: "http://x", reason: "" }, unused: { repository: "https://x", reason: "r" } } };
  const out = errorsFor({ allowlist: bad }).join("\n");
  assert.match(out, /"eslint" necesita "repository"/);
  assert.match(out, /"eslint" necesita "reason"/);
  assert.match(out, /"unused" no se usa en package.json/);
});

test("exige que el lockfile venga del registry con sha512", () => {
  const badLock = {
    lockfileVersion: 3,
    packages: {
      "": {},
      "node_modules/a": { resolved: "https://evil.example/a.tgz", integrity: "sha512-x" },
      "node_modules/b": { resolved: "https://registry.npmjs.org/b/-/b-1.tgz", integrity: "sha1-x" },
      "node_modules/c": { link: true },
    },
  };
  const out = errorsFor({ lock: badLock }).join("\n");
  assert.match(out, /"node_modules\/a" no se resuelve desde/);
  assert.match(out, /"node_modules\/b" no tiene hash de integridad sha512/);
  assert.match(out, /"node_modules\/c" es un link/);
  assert.match(errorsFor({ lock: { lockfileVersion: 1 } }).join("\n"), /lockfileVersion 2/);
});
