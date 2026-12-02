import { isPlainObject } from "./json";

/**
 * A deliberately small JSON Schema subset.
 *
 * Declared outputs only need the common structural checks. Unknown keywords are
 * ignored, which matches JSON Schema's extension model. `true`/`false` schemas
 * are supported.
 */
export type JsonSchema = boolean | Record<string, unknown>;

export class SchemaError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    super(errors.join("; "));
    this.name = "SchemaError";
    this.errors = errors;
  }
}

export function validateJsonSchema(
  value: unknown,
  schema: JsonSchema,
  path = "$",
): string[] {
  const errors: string[] = [];
  check(value, schema, path, errors);
  return errors;
}

export function assertJsonSchema(
  value: unknown,
  schema: JsonSchema,
  path = "$",
): void {
  const errors = validateJsonSchema(value, schema, path);
  if (errors.length > 0) throw new SchemaError(errors);
}

function check(
  value: unknown,
  schema: JsonSchema,
  path: string,
  errors: string[],
): void {
  if (schema === true) return;
  if (schema === false) {
    errors.push(`${path}: schema rejects all values`);
    return;
  }
  if (!isPlainObject(schema)) {
    errors.push(`${path}: schema must be an object or boolean`);
    return;
  }
  if (schema === undefined) return;

  if ("const" in schema && !deepEqual(value, schema.const)) {
    errors.push(`${path}: must equal the declared const`);
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((entry) => deepEqual(value, entry))) {
      errors.push(`${path}: must be one of the declared enum values`);
    }
  }

  if ("type" in schema) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((type) => matchesType(value, type));
    if (!matches) {
      errors.push(`${path}: expected ${types.join(" or ")}`);
      return;
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const [index, entry] of schema.allOf.entries()) {
      check(value, entry as JsonSchema, `${path}.allOf[${index}]`, errors);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(
      (entry) =>
        validateJsonSchema(value, entry as JsonSchema, path).length === 0,
    );
    if (!matched) errors.push(`${path}: does not match any anyOf branch`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (entry) =>
        validateJsonSchema(value, entry as JsonSchema, path).length === 0,
    );
    if (matches.length !== 1) {
      errors.push(`${path}: must match exactly one oneOf branch`);
    }
  }
  if (schema.not !== undefined) {
    if (
      validateJsonSchema(value, schema.not as JsonSchema, path).length === 0
    ) {
      errors.push(`${path}: matches a forbidden schema`);
    }
  }

  if (typeof value === "string") {
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      errors.push(`${path}: must have at least ${schema.minLength} characters`);
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      errors.push(`${path}: must have at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(`${path}: does not match pattern ${schema.pattern}`);
        }
      } catch {
        errors.push(`${path}: schema has an invalid pattern`);
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
    if (
      typeof schema.exclusiveMinimum === "number" &&
      value <= schema.exclusiveMinimum
    ) {
      errors.push(`${path}: must be > ${schema.exclusiveMinimum}`);
    }
    if (
      typeof schema.exclusiveMaximum === "number" &&
      value >= schema.exclusiveMaximum
    ) {
      errors.push(`${path}: must be < ${schema.exclusiveMaximum}`);
    }
    if (
      typeof schema.multipleOf === "number" &&
      schema.multipleOf > 0 &&
      Math.abs(
        value / schema.multipleOf - Math.round(value / schema.multipleOf),
      ) >
        Number.EPSILON * 10
    ) {
      errors.push(`${path}: must be a multiple of ${schema.multipleOf}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: must have at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: must have at most ${schema.maxItems} items`);
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        for (
          let i = 0;
          i < Math.min(value.length, schema.items.length);
          i += 1
        ) {
          check(
            value[i],
            schema.items[i] as JsonSchema,
            `${path}[${i}]`,
            errors,
          );
        }
      } else {
        for (let i = 0; i < value.length; i += 1) {
          check(value[i], schema.items as JsonSchema, `${path}[${i}]`, errors);
        }
      }
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (deepEqual(value[i], value[j])) {
            errors.push(`${path}[${j}]: duplicates item ${i}`);
          }
        }
      }
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties)
      ? schema.properties
      : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const name of required) {
      if (typeof name === "string" && !(name in value)) {
        errors.push(`${path}.${name}: is required`);
      }
    }
    for (const [name, entry] of Object.entries(value)) {
      if (name in properties) {
        check(entry, properties[name] as JsonSchema, `${path}.${name}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${name}: is not allowed`);
      } else if (isPlainObject(schema.additionalProperties)) {
        check(
          entry,
          schema.additionalProperties as JsonSchema,
          `${path}.${name}`,
          errors,
        );
      }
    }
    const keys = Object.keys(value);
    if (
      typeof schema.minProperties === "number" &&
      keys.length < schema.minProperties
    ) {
      errors.push(
        `${path}: must have at least ${schema.minProperties} properties`,
      );
    }
    if (
      typeof schema.maxProperties === "number" &&
      keys.length > schema.maxProperties
    ) {
      errors.push(
        `${path}: must have at most ${schema.maxProperties} properties`,
      );
    }
  }
}

function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((entry, index) => deepEqual(entry, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => key in right && deepEqual(left[key], right[key]))
    );
  }
  return false;
}
