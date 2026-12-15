/**
 * Validador de argumentos de capacidades: un subconjunto pequeño de JSON Schema,
 * sin dependencias. Solo objetos planos, sin propiedades adicionales.
 */

export type FieldSchema =
  | { type: "string"; maxLength: number; minLength?: number; pattern?: string; enum?: readonly string[]; description?: string }
  | { type: "integer" | "number"; minimum?: number; maximum?: number; description?: string }
  | { type: "boolean"; description?: string };

export interface ParamSchema {
  type: "object";
  properties: Readonly<Record<string, FieldSchema>>;
  required?: readonly string[];
}

export type ValidationResult = { ok: true; value: Readonly<Record<string, string | number | boolean>> } | { ok: false; errors: string[] };

const PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_NAMES = new Set(["__proto__", "constructor", "prototype"]);
/** Tope duro para cualquier string, aunque el esquema pida más. */
export const MAX_STRING_LENGTH = 65_536;
const MAX_PROPERTIES = 32;

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/**
 * Comprueba que un esquema use solo lo que el validador entiende y lo devuelve
 * con los patrones compilados. Lanza TypeError si no: la política no se acepta.
 */
export function compileSchema(schema: unknown, where: string): CompiledSchema {
  if (!isPlainObject(schema) || schema.type !== "object" || !isPlainObject(schema.properties)) {
    throw new TypeError(`${where}: el esquema debe ser { type: "object", properties: { … } }`);
  }
  for (const key of Object.keys(schema)) {
    if (!["type", "properties", "required", "additionalProperties"].includes(key)) throw new TypeError(`${where}: clave de esquema no admitida: ${key}`);
  }
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    throw new TypeError(`${where}: additionalProperties solo puede ser false`);
  }
  const names = Object.keys(schema.properties);
  if (names.length > MAX_PROPERTIES) throw new TypeError(`${where}: como máximo ${MAX_PROPERTIES} propiedades`);
  const fields = new Map<string, CompiledField>();
  for (const name of names) {
    if (!PROPERTY_NAME.test(name) || FORBIDDEN_NAMES.has(name)) throw new TypeError(`${where}: nombre de propiedad no permitido: ${name}`);
    fields.set(name, compileField(schema.properties[name], `${where}.${name}`));
  }
  const required = schema.required ?? [];
  if (!Array.isArray(required) || required.some((r) => typeof r !== "string" || !fields.has(r))) {
    throw new TypeError(`${where}: required debe listar propiedades declaradas`);
  }
  return { fields, required: new Set(required as string[]) };
}

interface CompiledField {
  schema: FieldSchema;
  regex: RegExp | null;
}

export interface CompiledSchema {
  fields: Map<string, CompiledField>;
  required: Set<string>;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const lengthLimit = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_STRING_LENGTH;

function compileField(field: unknown, where: string): CompiledField {
  if (!isPlainObject(field)) throw new TypeError(`${where}: definición inválida`);
  const allowed: Record<string, string[]> = {
    string: ["type", "maxLength", "minLength", "pattern", "enum", "description"],
    integer: ["type", "minimum", "maximum", "description"],
    number: ["type", "minimum", "maximum", "description"],
    boolean: ["type", "description"],
  };
  const keys = allowed[field.type as string];
  if (!keys) throw new TypeError(`${where}: type debe ser string, integer, number o boolean`);
  for (const key of Object.keys(field)) if (!keys.includes(key)) throw new TypeError(`${where}: clave no admitida para ${String(field.type)}: ${key}`);
  if (field.description !== undefined && typeof field.description !== "string") throw new TypeError(`${where}: description debe ser string`);

  if (field.type === "string") {
    if (!lengthLimit(field.maxLength)) throw new TypeError(`${where}: maxLength es obligatorio, entero entre 0 y ${MAX_STRING_LENGTH}`);
    if (field.minLength !== undefined && (!lengthLimit(field.minLength) || (field.minLength as number) > (field.maxLength as number))) {
      throw new TypeError(`${where}: minLength inválido`);
    }
    if (field.enum !== undefined && (!Array.isArray(field.enum) || field.enum.length === 0 || field.enum.some((e) => typeof e !== "string"))) {
      throw new TypeError(`${where}: enum debe ser una lista no vacía de strings`);
    }
    let regex: RegExp | null = null;
    if (field.pattern !== undefined) {
      if (typeof field.pattern !== "string") throw new TypeError(`${where}: pattern debe ser string`);
      try {
        regex = new RegExp(`^(?:${field.pattern})$`, "u");
      } catch {
        throw new TypeError(`${where}: pattern no es una expresión regular válida`);
      }
    }
    return { schema: field as FieldSchema, regex };
  }
  if (field.type === "integer" || field.type === "number") {
    for (const bound of ["minimum", "maximum"] as const) {
      if (field[bound] !== undefined && !finite(field[bound])) throw new TypeError(`${where}: ${bound} debe ser un número finito`);
    }
    if (finite(field.minimum) && finite(field.maximum) && field.minimum > field.maximum) throw new TypeError(`${where}: minimum > maximum`);
  }
  return { schema: field as FieldSchema, regex: null };
}

/**
 * Valida los argumentos que pidió el agente. Devuelve una copia congelada con
 * solo las propiedades declaradas, o la lista de errores. Nunca lanza.
 */
export function validateArgs(compiled: CompiledSchema, args: unknown): ValidationResult {
  if (!isPlainObject(args)) return { ok: false, errors: ["args debe ser un objeto"] };
  const errors: string[] = [];
  const out: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(args)) {
    if (!compiled.fields.has(key)) errors.push(`propiedad no permitida: ${key.slice(0, 64)}`);
  }
  for (const name of compiled.required) {
    if (!Object.hasOwn(args, name)) errors.push(`falta la propiedad: ${name}`);
  }
  for (const [name, { schema, regex }] of compiled.fields) {
    if (!Object.hasOwn(args, name)) continue;
    const value = args[name];
    switch (schema.type) {
      case "string": {
        if (typeof value !== "string") {
          errors.push(`${name}: debe ser string`);
          break;
        }
        // Se cuenta en puntos de código, igual que en JSON Schema.
        const length = [...value].length;
        if (length > schema.maxLength) errors.push(`${name}: más de ${schema.maxLength} caracteres`);
        else if (schema.minLength !== undefined && length < schema.minLength) errors.push(`${name}: menos de ${schema.minLength} caracteres`);
        else if (schema.enum && !schema.enum.includes(value)) errors.push(`${name}: valor no permitido`);
        else if (regex && !regex.test(value)) errors.push(`${name}: no cumple el patrón`);
        else out[name] = value;
        break;
      }
      case "integer":
      case "number": {
        if (!finite(value) || (schema.type === "integer" && !Number.isSafeInteger(value))) {
          errors.push(`${name}: debe ser ${schema.type === "integer" ? "un entero" : "un número finito"}`);
        } else if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${name}: menor que ${schema.minimum}`);
        else if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${name}: mayor que ${schema.maximum}`);
        else out[name] = value;
        break;
      }
      case "boolean": {
        if (typeof value !== "boolean") errors.push(`${name}: debe ser boolean`);
        else out[name] = value;
        break;
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: Object.freeze(out) };
}
