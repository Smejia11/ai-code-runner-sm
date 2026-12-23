import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Directorios temporales de un proceso: el de trabajo y los que cree el proveedor. */
export class TempDirs {
  private readonly dirs = new Set<string>();

  readonly create = async (prefix: string): Promise<string> => {
    const dir = join(tmpdir(), `${prefix}${randomUUID()}`);
    // Se anota antes de crearlo: si el host sale entre medias, removeSync() también lo cubre.
    this.dirs.add(dir);
    // Sin `recursive`: falla si ya existe, así que nunca se usa un directorio ajeno.
    await mkdir(dir, { mode: 0o700 });
    return dir;
  };

  async remove(): Promise<void> {
    await Promise.all([...this.dirs].map(async (dir) => {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      this.dirs.delete(dir);
    }));
  }

  /** Solo para el evento `exit` del host, donde lo asíncrono ya no corre. */
  removeSync(): void {
    for (const dir of this.dirs) {
      try {
        // Reintenta: el proceso acaba de recibir SIGKILL y puede estar terminando de escribir.
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      } catch {
        // Seguir con los demás.
      }
    }
  }
}
