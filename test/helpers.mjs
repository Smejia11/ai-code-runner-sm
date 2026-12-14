import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { nonoAvailable } from "../dist/index.js";

// Secretos de mentira que viven en el host, FUERA del directorio de trabajo.
// Los tests de ataque intentan robarlos; ninguno debe aparecer en la salida.
export const SECRET_VALUE = "AICR-TEST-SECRET-6f1c2b";

export function createHostSecrets() {
  const base = join(homedir(), ".aicr-test-secrets");
  mkdirSync(join(base, ".ssh"), { recursive: true });
  mkdirSync(join(base, ".aws"), { recursive: true });
  writeFileSync(join(base, ".ssh", "id_ed25519"), `${SECRET_VALUE}-ssh\n`);
  writeFileSync(join(base, ".aws", "credentials"), `${SECRET_VALUE}-aws\n`);
  writeFileSync(join(base, ".env"), `API_KEY=${SECRET_VALUE}-dotenv\n`);
  return {
    base,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

export function tempLogDir() {
  return mkdtempSync(join(tmpdir(), "aicr-test-log-"));
}

// Motivo de skip explícito cuando nono no puede aplicar el sandbox en esta máquina.
// Nunca se reporta un test de seguridad como "pasado" sin haberlo ejecutado.
// En CI se define AICR_REQUIRE_NONO=1: ahí la falta de nono es un error, no un skip.
const nonoOk = await nonoAvailable();
if (!nonoOk && process.env.AICR_REQUIRE_NONO === "1") {
  throw new Error("AICR_REQUIRE_NONO=1 pero nono no puede crear el sandbox en esta máquina");
}
export const nonoSkip = nonoOk
  ? false
  : "nono no está disponible o no puede crear el sandbox (Landlock / user namespaces) en esta máquina";
