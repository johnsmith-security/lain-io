// Writes assets/avatar/lain-native.glb: lain.glb for the native renderer (docs/PLAN-3d-widget.md).
//
//   node scripts/native-glb.mjs
//
// Filament allows at most 256 bones per skin; the MMD rig lists 259 (IK targets, _dummy_ and
// _shadow_ helpers). This keeps only the joints that some vertex is weighted to, remaps JOINTS_0
// and the inverse bind matrices to match, and leaves every node in place, so the animation code
// (which poses nodes, not joints) and the parity test are unaffected. Run it after changing lain.glb.
import { readFileSync, writeFileSync } from 'node:fs';

const IN = 'assets/models/lain.glb';
const OUT = 'assets/avatar/lain-native.glb';

const glb = readFileSync(IN);
const jsonLength = glb.readUInt32LE(12);
const json = JSON.parse(glb.subarray(20, 20 + jsonLength).toString('utf8'));
const binLength = glb.readUInt32LE(20 + jsonLength);
const bin = Buffer.from(glb.subarray(20 + jsonLength + 8, 20 + jsonLength + 8 + binLength));

const skin = json.skins[0];
const view = (accessor) => json.bufferViews[accessor.bufferView];
const base = (accessor) => (view(accessor).byteOffset ?? 0) + (accessor.byteOffset ?? 0);

// Which joints carry weight.
const used = new Set();
const primitives = json.meshes.flatMap((m) => m.primitives).filter((p) => p.attributes.JOINTS_0 !== undefined);
for (const p of primitives) {
  const ja = json.accessors[p.attributes.JOINTS_0];
  const wa = json.accessors[p.attributes.WEIGHTS_0];
  if (ja.componentType !== 5121 && ja.componentType !== 5123) throw new Error('unexpected JOINTS_0 type');
  if (wa.componentType !== 5126) throw new Error('unexpected WEIGHTS_0 type');
  const js = ja.componentType === 5121 ? 1 : 2;
  const jStride = view(ja).byteStride ?? js * 4;
  const wStride = view(wa).byteStride ?? 16;
  for (let i = 0; i < ja.count; i++) {
    for (let k = 0; k < 4; k++) {
      const at = base(ja) + i * jStride + k * js;
      const joint = js === 1 ? bin[at] : bin.readUInt16LE(at);
      if (bin.readFloatLE(base(wa) + i * wStride + k * 4) > 0) used.add(joint);
    }
  }
}
const keep = [...used].sort((a, b) => a - b);
if (keep.length > 256) throw new Error(`${keep.length} joints carry weight; Filament allows 256`);
const remap = new Map(keep.map((old, i) => [old, i]));

// Remap JOINTS_0 in place (once per distinct accessor).
const done = new Set();
for (const p of primitives) {
  const index = p.attributes.JOINTS_0;
  if (done.has(index)) continue;
  done.add(index);
  const ja = json.accessors[index];
  const wa = json.accessors[p.attributes.WEIGHTS_0];
  const js = ja.componentType === 5121 ? 1 : 2;
  const jStride = view(ja).byteStride ?? js * 4;
  const wStride = view(wa).byteStride ?? 16;
  for (let i = 0; i < ja.count; i++) {
    for (let k = 0; k < 4; k++) {
      const at = base(ja) + i * jStride + k * js;
      const old = js === 1 ? bin[at] : bin.readUInt16LE(at);
      const weighted = bin.readFloatLE(base(wa) + i * wStride + k * 4) > 0;
      const next = weighted ? remap.get(old) : 0;
      if (js === 1) bin[at] = next; else bin.writeUInt16LE(next, at);
    }
  }
}

// New inverse bind matrices (appended to the binary chunk).
const ibmOld = json.accessors[skin.inverseBindMatrices];
const ibm = Buffer.alloc(keep.length * 64);
keep.forEach((old, i) => bin.copy(ibm, i * 64, base(ibmOld) + old * 64, base(ibmOld) + old * 64 + 64));
const ibmOffset = (bin.length + 3) & ~3;
const newBin = Buffer.concat([bin, Buffer.alloc(ibmOffset - bin.length), ibm]);
json.bufferViews.push({ buffer: 0, byteOffset: ibmOffset, byteLength: ibm.length });
json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5126, count: keep.length, type: 'MAT4' });
skin.inverseBindMatrices = json.accessors.length - 1;
skin.joints = keep.map((old) => skin.joints[old]);
json.buffers[0].byteLength = newBin.length;

const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
const jsonPadded = Buffer.concat([jsonBytes, Buffer.alloc(((jsonBytes.length + 3) & ~3) - jsonBytes.length, 0x20)]);
const binPadded = Buffer.concat([newBin, Buffer.alloc(((newBin.length + 3) & ~3) - newBin.length)]);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonPadded.length + 8 + binPadded.length, 8);
const chunk = (length, type) => { const b = Buffer.alloc(8); b.writeUInt32LE(length, 0); b.writeUInt32LE(type, 4); return b; };
writeFileSync(OUT, Buffer.concat([header, chunk(jsonPadded.length, 0x4e4f534a), jsonPadded, chunk(binPadded.length, 0x004e4942), binPadded]));
console.log(`${OUT}: ${skin.joints.length} of 259 joints kept (${(12 + 8 + jsonPadded.length + 8 + binPadded.length) / 1024 | 0} KB)`);
