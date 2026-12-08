/**
 * JSON Schema as a TypeScript type, for the tool text of built-in extensions. Properties keep the schema's order.
 * Inline: everything on one line. Commented: an object with a described property puts one property per line, with its
 * description as a `//` comment above it.
 */
type Schema = Record<string, unknown>;

export function inlineType(schema: unknown): string {
  return render(schema, false, "");
}

export function commentedType(schema: unknown): string {
  return render(schema, true, "");
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function render(value: unknown, comments: boolean, indent: string): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown";
  const schema = value as Schema;
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return union(schema.enum.map((item) => JSON.stringify(item)));
  const members = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined);
  if (members) return union(members.map((member) => render(member, comments, indent)));
  if (Array.isArray(schema.type))
    return union(schema.type.map((type) => render({ ...schema, type }, comments, indent)));
  switch (schema.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `Array<${schema.items === undefined ? "unknown" : render(schema.items, comments, indent)}>`;
    case "object":
      return object(schema, comments, indent);
    default:
      return "unknown";
  }
}

function object(schema: Schema, comments: boolean, indent: string): string {
  const properties = schema.properties && typeof schema.properties === "object" ? (schema.properties as Schema) : {};
  const names = Object.keys(properties);
  if (names.length === 0) {
    if (schema.additionalProperties === false) return "{}";
    const values = schema.additionalProperties;
    return `Record<string, ${values && typeof values === "object" ? render(values, comments, indent) : "unknown"}>`;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const described = comments && names.some((name) => typeof (properties[name] as Schema)?.description === "string");
  const inner = described ? `${indent}  ` : indent;
  const fields = names.map((name) => {
    const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
    const field = `${key}${required.has(name) ? "" : "?"}: ${render(properties[name], comments, inner)}`;
    const description = (properties[name] as Schema)?.description;
    if (!described || typeof description !== "string") return field;
    return `${description.split("\n").map((line) => `// ${line}`).join(`\n${inner}`)}\n${inner}${field}`;
  });
  return described
    ? `{\n${fields.map((field) => `${inner}${field};`).join("\n")}\n${indent}}`
    : `{ ${fields.join("; ")} }`;
}

function union(types: string[]): string {
  return types.length === 0 ? "never" : [...new Set(types)].join(" | ");
}
