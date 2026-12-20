// RV-04 (docs/measurements/RV-04-upstream-mapper.md): faults in the fix of DOC-17 R-04 — the reference
// host's upstreamTicketOf passes every present attribute and field value on as it is (of the wrong
// type, or null, included) and leaves out only an absent one, so that authorize (INVALID_INPUT) and the
// projection (INVALID_SOURCE) refuse a type violation as a whole.

const MAP = "examples/reference-host/src/upstream.mjs";
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=60000", ...files] });
const ATTRS = "  for (const name of ATTRIBUTES) if (Object.hasOwn(value, name)) attributes[name] = value[name];";
const FIELDS = "  for (const name of FIELDS) if (Object.hasOwn(value, name)) values[name] = value[name];";

export default {
  id: "RV-04",
  record: "docs/measurements/RV-04-upstream-mapper.md",
  stages: [test("host.test", "examples/reference-host/test/upstream.test.mjs")],
  faults: [
    { name: "型の違う属性を落とす（直す前）", edits: [{ file: MAP, find: ATTRS, replace: "  for (const name of ATTRIBUTES) if (Object.hasOwn(value, name) && typeof value[name] === typeof ({ ownerId: '', restricted: false, status: '', priority: 0 })[name]) attributes[name] = value[name];" }] },
    { name: "型の違うfieldを落とす（直す前）", edits: [{ file: MAP, find: FIELDS, replace: "  for (const name of FIELDS) if (Object.hasOwn(value, name) && typeof value[name] === 'string') values[name] = value[name];" }] },
    { name: "nullの属性を落とす", edits: [{ file: MAP, find: ATTRS, replace: "  for (const name of ATTRIBUTES) if (Object.hasOwn(value, name) && value[name] !== null) attributes[name] = value[name];" }] },
    { name: "ない属性もundefinedで写す", edits: [{ file: MAP, find: ATTRS, replace: "  for (const name of ATTRIBUTES) attributes[name] = value[name];" }] },
  ],
};
