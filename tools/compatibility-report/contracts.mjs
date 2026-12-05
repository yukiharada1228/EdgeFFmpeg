// A lossless storage codec for exact comparison contracts. Resolved reports keep
// the legacy flat records; only checked-in repeated metadata is interned.
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function clone(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(clone);
  if (object(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
  throw new Error('Non-JSON comparison contract metadata');
}
function groupFields(group) {
  if (!object(group) || Object.keys(group).length !== 2 || !own(group, 'keys') || !own(group, 'values') || !Array.isArray(group.keys) || !object(group.values)) throw new Error('Invalid contract metadata group');
  const keys = group.keys;
  if (keys.some(key => typeof key !== 'string') || new Set(keys).size !== keys.length || !keys.includes('id') || !keys.includes('name')) throw new Error('Invalid contract field order');
  const shared = keys.filter(key => key !== 'id' && key !== 'name');
  if (shared.length !== Object.keys(group.values).length || shared.some(key => !own(group.values, key)) || own(group.values, 'id') || own(group.values, 'name')) throw new Error('Invalid shared contract fields');
  return keys;
}
/** Legacy arrays remain accepted. Compact records preserve every key, value,
 * field order and contract order, with independent mutable metadata per case. */
export function decodeContractDocument(document) {
  if (Array.isArray(document)) return document;
  if (!object(document) || Object.keys(document).length !== 3 || !['schemaVersion', 'groups', 'contracts'].every(key => own(document, key)) || document.schemaVersion !== 1 || !Array.isArray(document.groups) || !Array.isArray(document.contracts)) throw new Error('Invalid comparison contract document');
  const groups = document.groups.map(group => ({ keys: groupFields(group), values: group.values }));
  return document.contracts.map(row => {
    if (!Array.isArray(row) || row.length !== 3 || !Number.isSafeInteger(row[0]) || row[0] < 0 || row[0] >= groups.length || typeof row[1] !== 'string' || !row[1] || typeof row[2] !== 'string' || !row[2]) throw new Error('Invalid compact comparison contract');
    const group = groups[row[0]];
    return Object.fromEntries(group.keys.map(key => [key, key === 'id' ? row[1] : key === 'name' ? row[2] : clone(group.values[key])]));
  });
}
/** First-seen metadata ordering makes append-only case registration stable. */
export function encodeContractDocument(input) {
  const contracts = decodeContractDocument(input), groups = [], indices = new Map(), rows = [];
  for (const contract of contracts) {
    if (!object(contract) || !own(contract, 'id') || !own(contract, 'name') || typeof contract.id !== 'string' || !contract.id || typeof contract.name !== 'string' || !contract.name) throw new Error('Invalid comparison contract record');
    const group = { keys: Object.keys(contract), values: Object.fromEntries(Object.entries(contract).filter(([key]) => key !== 'id' && key !== 'name')) };
    groupFields(group);
    const signature = JSON.stringify(group);
    let index = indices.get(signature);
    if (index === undefined) { index = groups.length; indices.set(signature, index); groups.push(clone(group)); }
    rows.push([index, contract.id, contract.name]);
  }
  return { schemaVersion: 1, groups, contracts: rows };
}
/** One tuple per line keeps case IDs and exact test names visible in diffs. */
export function stringifyContractDocument(input) {
  const document = encodeContractDocument(input);
  return '{\n  "schemaVersion": 1,\n  "groups": ' + JSON.stringify(document.groups, null, 2).replaceAll('\n', '\n  ') + ',\n  "contracts": [\n' + document.contracts.map(row => '    ' + JSON.stringify(row)).join(',\n') + '\n  ]\n}\n';
}
