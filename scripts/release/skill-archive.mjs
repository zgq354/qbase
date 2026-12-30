export function validateSkillPath(path) {
  if (Buffer.byteLength(path) > 100 || path.split("/").some(segment =>
    !/^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]*$/.test(segment) || segment.endsWith(".") ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(segment))) {
    throw Error("Unsafe Skill path: " + path);
  }
}

export function skillTar(files) {
  const blocks = [];
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path);
    const header = Buffer.alloc(512);
    const octal = (offset, width, value) => header.write(value.toString(8).padStart(width - 1, "0"), offset);
    header.write(path);
    octal(100, 8, 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, bytes.length);
    octal(136, 12, 0);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\x0000", 257);
    octal(148, 7, header.reduce((sum, byte) => sum + byte, 0));
    header[154] = 0;
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
