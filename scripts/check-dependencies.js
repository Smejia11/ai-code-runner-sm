// Comprueba que cada paquete de package.json fue aprobado por el mantenedor y que
// package-lock.json solo instala paquetes del registry de npm con hash sha512.
//
// Un nombre de paquete inventado por una IA, o uno parecido a uno real
// (slopsquatting, typosquatting), no puede llegar a `main` sin un cambio visible en
// .github/allowed-dependencies.json dentro del mismo pull request.
//
// Sin dependencias ni red: el CI lo corre antes de que `npm ci` instale nada.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = "https://registry.npmjs.org/";
export const ALLOWLIST_FILE = ".github/allowed-dependencies.json";
const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "bundleDependencies", "bundledDependencies"];
const DECLARED_FIELDS = ["devDependencies", "peerDependencies"];
// Una versión o rango del registry. Rechaza alias (npm:otro), git, atajos de GitHub
// (usuario/repo), URLs y rutas locales (file:, link:).
const REGISTRY_SPEC = /^[\w.^~<>=|*\s-]+$/;

function isEmpty(value) {
  if (value === undefined || value === null || value === false) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

export function checkDependencies({ pkg, lock, allowlist }) {
  const errors = [];
  const allowed = allowlist?.packages ?? {};

  for (const field of RUNTIME_FIELDS) {
    if (!isEmpty(pkg[field])) {
      errors.push(`package.json: "${field}" debe quedar vacío (sin dependencias de runtime).`);
    }
  }

  const declared = new Set();
  for (const field of DECLARED_FIELDS) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      declared.add(name);
      if (!Object.hasOwn(allowed, name)) {
        errors.push(
          `package.json: "${name}" (${field}) no está en ${ALLOWLIST_FILE}. Verifica en npmjs.com ` +
            "que el nombre exista y que sus mantenedores y repositorio sean los esperados, " +
            "y agrégalo con su repositorio y el motivo.",
        );
      }
      if (typeof spec !== "string" || !REGISTRY_SPEC.test(spec)) {
        errors.push(`package.json: "${name}" (${field}) debe ser un rango de versión del registry de npm, no ${JSON.stringify(spec)}.`);
      }
    }
  }

  for (const [name, entry] of Object.entries(allowed)) {
    if (!declared.has(name)) {
      errors.push(`${ALLOWLIST_FILE}: "${name}" no se usa en package.json; elimínalo.`);
    }
    if (typeof entry?.repository !== "string" || !entry.repository.startsWith("https://")) {
      errors.push(`${ALLOWLIST_FILE}: "${name}" necesita "repository" (URL https).`);
    }
    if (typeof entry?.reason !== "string" || entry.reason.trim() === "") {
      errors.push(`${ALLOWLIST_FILE}: "${name}" necesita "reason".`);
    }
  }

  if (lock) {
    if (!(lock.lockfileVersion >= 2) || !lock.packages) {
      errors.push("package-lock.json: se requiere lockfileVersion 2 o superior.");
    } else {
      for (const [location, entry] of Object.entries(lock.packages)) {
        if (location === "") continue;
        if (entry.link) {
          errors.push(`package-lock.json: "${location}" es un link; solo se permiten paquetes del registry.`);
          continue;
        }
        if (typeof entry.resolved !== "string" || !entry.resolved.startsWith(REGISTRY)) {
          errors.push(`package-lock.json: "${location}" no se resuelve desde ${REGISTRY}.`);
        }
        if (typeof entry.integrity !== "string" || !entry.integrity.startsWith("sha512-")) {
          errors.push(`package-lock.json: "${location}" no tiene hash de integridad sha512.`);
        }
      }
    }
  }

  return errors;
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

export function main(root) {
  const lockFile = join(root, "package-lock.json");
  const lock = existsSync(lockFile) ? readJson(lockFile) : null;
  const errors = checkDependencies({
    pkg: readJson(join(root, "package.json")),
    lock,
    allowlist: readJson(join(root, ALLOWLIST_FILE)),
  });
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    return 1;
  }
  const count = lock ? Object.keys(lock.packages).length - 1 : 0;
  console.log(
    `Dependencias aprobadas en ${ALLOWLIST_FILE}; ` +
      (lock ? `${count} paquetes de package-lock.json vienen de ${REGISTRY} con hash sha512.` : "no hay package-lock.json que revisar."),
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(join(dirname(fileURLToPath(import.meta.url)), ".."));
}
