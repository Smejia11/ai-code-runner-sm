import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProviderName } from "./types.js";

/**
 * Registro de los procesos de sandbox vivos, para `ai-runner ps`. Cada host escribe un
 * archivo en ~/.ai-code-runner/ps, fuera del alcance del sandbox, y lo borra cuando no
 * le quedan procesos. Solo guarda metadatos: nunca código, salida ni entorno.
 *
 * Es informativo: ningún fallo al escribirlo cambia una ejecución, y no debe usarse
 * para decidir a qué proceso mandar señales.
 */
export const registryDir = () => join(homedir(), ".ai-code-runner", "ps");

const STATES = ["starting", "idle", "running"] as const;
export type ProcessState = (typeof STATES)[number];
const PROVIDERS: readonly ProviderName[] = ["nono", "local-unsafe"];

interface Entry {
  /** Líder del grupo de procesos (el supervisor de nono, o node con local-unsafe). */
  pid: number;
  /** Hora de inicio según el kernel; junto con el PID identifica al proceso. null fuera de Linux. */
  start: string | null;
  provider: ProviderName;
  warm: boolean;
  state: ProcessState;
  logId: string | null;
  startedAt: number;
  stateSince: number;
}

interface HostFile {
  scope: string;
  processes: Entry[];
}

export interface ProcessInfo {
  pid: number;
  state: ProcessState;
  provider: ProviderName;
  /** true si es de un pool. */
  warm: boolean;
  /** Ejecución en curso; null mientras espera. */
  logId: string | null;
  hostPid: number | null;
  startedAt: string;
  /** Tiempo en el estado actual. */
  elapsedMs: number;
  /** RSS sumado del grupo de procesos; null si no se puede leer (fuera de Linux). */
  rssBytes: number | null;
}

interface ProcStat { zombie: boolean; ppid: number; pgrp: number; start: string }

function procStat(pid: number | string): ProcStat | undefined {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "latin1");
    // El nombre va entre paréntesis y puede contener espacios: los campos empiezan tras el último ")".
    const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
    return { zombie: f[0] === "Z" || f[0] === "X", ppid: Number(f[1]), pgrp: Number(f[2]), start: f[19] ?? "" };
  } catch {
    return undefined;
  }
}

/** Arranque del sistema y espacio de PIDs: un PID de otro contenedor o de antes de reiniciar no significa nada aquí. */
function currentScope(): string {
  try {
    return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    return process.platform;
  }
}

function isAlive(e: Entry): boolean {
  if (e.start !== null) {
    const st = procStat(e.pid);
    return st !== undefined && !st.zombie && st.start === e.start;
  }
  try {
    process.kill(e.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object";

/** Valida todo lo que se muestra: un archivo manipulado no puede inyectar texto en la terminal. */
function parseEntry(v: unknown): Entry | undefined {
  if (!isRecord(v)) return undefined;
  const { pid, start, provider, warm, state, logId, startedAt, stateSince } = v;
  const time = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (start !== null && (typeof start !== "string" || !/^\d+$/.test(start))) return undefined;
  if (logId !== null && (typeof logId !== "string" || !/^[0-9a-f-]{36}$/.test(logId))) return undefined;
  if (typeof warm !== "boolean" || !time(startedAt) || !time(stateSince)) return undefined;
  if (!PROVIDERS.includes(provider as ProviderName) || !STATES.includes(state as ProcessState)) return undefined;
  return { pid, start, provider: provider as ProviderName, warm, state: state as ProcessState, logId, startedAt, stateSince };
}

const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Lee un archivo normal de hasta MAX_FILE_BYTES. Se abre una sola vez y todo se comprueba
 * sobre ese descriptor, así que cambiar el archivo entre medias no salta la comprobación.
 * O_NONBLOCK evita quedarse esperando al abrir una tubería con nombre.
 */
function readBounded(path: string): string | undefined {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(16 * 1024);
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return Buffer.concat(chunks).toString("utf8");
      total += n;
      if (total > MAX_FILE_BYTES) return undefined;
      chunks.push(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

function readHostFile(path: string): HostFile | undefined {
  try {
    const text = readBounded(path);
    if (text === undefined) return undefined;
    const v: unknown = JSON.parse(text);
    if (!isRecord(v) || typeof v.scope !== "string" || !Array.isArray(v.processes)) return undefined;
    return { scope: v.scope, processes: v.processes.map(parseEntry).filter((e) => e !== undefined) };
  } catch {
    return undefined;
  }
}

function hostFiles(): string[] {
  try {
    return readdirSync(registryDir()).filter((n) => n.endsWith(".json")).map((n) => join(registryDir(), n));
  } catch {
    return [];
  }
}

// ── Escritura (proceso host) ────────────────────────────────────────────────

const live = new Set<Entry>();
const fileName = `${randomUUID()}.json`;
let scope: string | undefined;
let pruned = false;
/** Archivo escrito por este host, si existe. */
let written: string | undefined;
let timer: NodeJS.Timeout | undefined;
let writing = false;
let dirty = false;
let exiting = false;
/** Los cambios se agrupan: con muchas ejecuciones a la vez se escribe el archivo una sola vez. */
const FLUSH_MS = 50;

/** Borra registros de este sistema cuyos procesos ya no existen (hosts que murieron sin limpiar). */
function prune(): void {
  for (const path of hostFiles()) {
    const f = readHostFile(path);
    if (f && f.scope === scope && !f.processes.some(isAlive)) rmSync(path, { force: true });
  }
}

const snapshot = () => JSON.stringify({ scope: (scope ??= currentScope()), processes: [...live] } satisfies HostFile);

function pruneOnce(): void {
  if (pruned) return;
  pruned = true;
  scope ??= currentScope();
  prune();
}

function changed(): void {
  dirty = true;
  // En el evento `exit` ya no corre nada asíncrono.
  if (exiting) return flushSync();
  if (timer || writing) return;
  timer = setTimeout(() => {
    timer = undefined;
    void flush();
  }, FLUSH_MS);
  timer.unref();
}

/** Una escritura a la vez: una vieja nunca pisa a una más nueva. */
async function flush(): Promise<void> {
  writing = true;
  dirty = false;
  try {
    pruneOnce();
    if (live.size === 0) {
      if (written) await rm(written, { force: true });
      written = undefined;
    } else {
      const path = join(registryDir(), fileName);
      await mkdir(registryDir(), { recursive: true, mode: 0o700 });
      // Escribir y renombrar: ps nunca ve un archivo a medias.
      written = path;
      await writeFile(`${path}.tmp`, snapshot(), { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    }
  } catch {
    // Informativo: sin registro, la ejecución sigue igual.
  } finally {
    writing = false;
    if (dirty) changed();
  }
}

function flushSync(): void {
  if (!dirty && !writing) return;
  dirty = false;
  try {
    pruneOnce();
    if (live.size === 0) {
      if (written) for (const p of [written, `${written}.tmp`]) rmSync(p, { force: true });
      return;
    }
    const path = join(registryDir(), fileName);
    mkdirSync(registryDir(), { recursive: true, mode: 0o700 });
    written = path;
    writeFileSync(`${path}.exit.tmp`, snapshot(), { mode: 0o600 });
    renameSync(`${path}.exit.tmp`, path);
  } catch {
    // Igual que flush().
  }
}

let hooked = false;
function hookExit(): void {
  if (hooked) return;
  hooked = true;
  process.once("exit", () => {
    exiting = true;
    flushSync();
  });
}

export interface ProcessHandle {
  update(state: ProcessState, logId?: string): void;
  remove(): void;
}

/** Anota un proceso recién lanzado. `pid` es undefined si no llegó a lanzarse. */
export function registerProcess(pid: number | undefined, info: { provider: ProviderName; warm: boolean; logId?: string }): ProcessHandle {
  if (pid === undefined) return { update() {}, remove() {} };
  const now = Date.now();
  const entry: Entry = {
    pid,
    start: procStat(pid)?.start ?? null,
    provider: info.provider,
    warm: info.warm,
    state: "starting",
    logId: info.logId ?? null,
    startedAt: now,
    stateSince: now,
  };
  live.add(entry);
  hookExit();
  changed();
  return {
    update(state, logId) {
      if (!live.has(entry)) return;
      entry.state = state;
      entry.stateSince = Date.now();
      if (logId !== undefined) entry.logId = logId;
      changed();
    },
    remove() {
      if (live.delete(entry)) changed();
    },
  };
}

// ── Lectura (ai-runner ps) ──────────────────────────────────────────────────

/** RSS sumado de cada grupo de procesos. Vacío fuera de Linux. */
function groupMemory(): Map<number, number> {
  const groups = new Map<number, number>();
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((n) => /^\d+$/.test(n));
  } catch {
    return groups;
  }
  for (const pid of pids) {
    const st = procStat(pid);
    if (!st) continue;
    try {
      const kb = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "latin1"))?.[1];
      if (kb) groups.set(st.pgrp, (groups.get(st.pgrp) ?? 0) + Number(kb) * 1024);
    } catch {
      // Terminó mientras se leía.
    }
  }
  return groups;
}

/** Procesos vivos de todos los hosts de este usuario. No escribe ni borra nada. */
export function listProcesses(): ProcessInfo[] {
  const here = currentScope();
  const entries = hostFiles().flatMap((p) => {
    const f = readHostFile(p);
    return f && f.scope === here ? f.processes.filter(isAlive) : [];
  });
  if (entries.length === 0) return [];
  const memory = groupMemory();
  const now = Date.now();
  return entries
    .sort((a, b) => a.startedAt - b.startedAt || a.pid - b.pid)
    .map((e) => ({
      pid: e.pid,
      state: e.state,
      provider: e.provider,
      warm: e.warm,
      logId: e.logId,
      hostPid: procStat(e.pid)?.ppid ?? null,
      startedAt: new Date(e.startedAt).toISOString(),
      elapsedMs: Math.max(0, now - e.stateSince),
      rssBytes: memory.get(e.pid) ?? null,
    }));
}
