import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { Buffer } from 'node:buffer';
import { cp, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${result.stderr || result.stdout}`);
  return result.stdout.trim();
};
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type); const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([size, name, data, checksum]);
}
function png() {
  const width = 600, height = 360, stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride; raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      let color = [245,247,250,255];
      // Soft, restrained drop zones around the two icon centers.
      for (const [cx,cy] of [[165,175],[435,175]]) {
        const dx = Math.abs(x-cx), dy = Math.abs(y-cy);
        const edge = dx >= 58 && dx <= 68 && dy <= 66 || dy >= 56 && dy <= 66 && dx <= 68;
        if (edge) color = [220,228,234,255];
      }
      // Antialiased arrow, rendered at 4x coverage using geometric distance.
      let coverage = 0;
      for (const [ox,oy] of [[.125,.125],[.375,.125],[.625,.125],[.875,.125],[.125,.375],[.375,.375],[.625,.375],[.875,.375],[.125,.625],[.375,.625],[.625,.625],[.875,.625],[.125,.875],[.375,.875],[.625,.875],[.875,.875]]) {
        const ax=x+ox, ay=y+oy;
        const shaft = ax >= 248 && ax <= 346 && Math.abs(ay-175) <= 3;
        const head = ax >= 332 && ax <= 357 && Math.abs(ay-175) <= (ax-332)*0.82;
        if (shaft || head) coverage++;
      }
      if (coverage) {
        const alpha = coverage / 16, ink = [31,110,130];
        color = color.map((v,i) => i === 3 ? 255 : Math.round(v * (1-alpha) + ink[i] * alpha));
      }
      raw.set(color, p);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width,0); ihdr.writeUInt32BE(height,4); ihdr[8]=8; ihdr[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR',ihdr), chunk('IDAT',deflateSync(raw,{level:9})), chunk('IEND',Buffer.alloc(0))]);
}
function u16(value) { const b=Buffer.alloc(2); b.writeUInt16BE(value); return b; }
function i16(value) { const b=Buffer.alloc(2); b.writeInt16BE(value); return b; }
function u32(value) { const b=Buffer.alloc(4); b.writeUInt32BE(value >>> 0); return b; }
function fourcc(value) { return Buffer.from(value, 'ascii'); }
function utf16be(value) {
  const le=Buffer.from(value,'utf16le');
  for(let i=0;i<le.length;i+=2) [le[i],le[i+1]]=[le[i+1],le[i]];
  return le;
}
function binaryPlist(entries) {
  const objects=[];
  const integerWidth=value=>value<0x100?1:value<0x10000?2:value<=0xffffffff?4:8;
  const integerBytes=(value,width)=>{const b=Buffer.alloc(width);if(width===8)b.writeBigUInt64BE(BigInt(value));else if(width===4)b.writeUInt32BE(value);else if(width===2)b.writeUInt16BE(value);else b.writeUInt8(value);return b;};
  const lengthPrefix=(marker,length)=>length<15?Buffer.from([marker|length]):Buffer.concat([Buffer.from([marker|15]),Buffer.from([0x10|Math.log2(integerWidth(length))]),integerBytes(length,integerWidth(length))]);
  const stringObject=value=>{const ascii=Buffer.from(value,'ascii');return Buffer.concat([lengthPrefix(0x50,ascii.length),ascii]);};
  const dataObject=value=>Buffer.concat([lengthPrefix(0x40,value.length),value]);
  const boolObject=value=>Buffer.from([value?0x09:0x08]);
  const intObject=value=>{const width=integerWidth(value);return Buffer.concat([Buffer.from([0x10|Math.log2(width)]),integerBytes(value,width)]);};
  const realObject=value=>{const out=Buffer.alloc(9);out[0]=0x23;out.writeDoubleBE(value,1);return out;};
  objects.push(null);
  const keyRefs=[],valueRefs=[];
  for(const [key,value] of entries){
    keyRefs.push(objects.length);objects.push(stringObject(key));
    valueRefs.push(objects.length);
    objects.push(Buffer.isBuffer(value)?dataObject(value):typeof value==='boolean'?boolObject(value):typeof value==='number'?realObject(value):value&&typeof value==='object'&&Number.isInteger(value.plistInteger)?intObject(value.plistInteger):stringObject(value));
  }
  const refSize=objects.length<=0x100?1:objects.length<=0x10000?2:4;
  const refs=[...keyRefs,...valueRefs].map(ref=>integerBytes(ref,refSize));
  objects[0]=Buffer.concat([lengthPrefix(0xd0,entries.length),...refs]);
  const objectOffsets=[];let cursor=8;
  for(const object of objects){objectOffsets.push(cursor);cursor+=object.length;}
  const maxOffset=objectOffsets.at(-1) ?? 0;
  const offsetSize=maxOffset<0x100?1:maxOffset<0x10000?2:4;
  const offsetTable=Buffer.concat(objectOffsets.map(offset=>integerBytes(offset,offsetSize)));
  const offsetTableOffset=cursor;
  const trailer=Buffer.alloc(32);trailer[6]=offsetSize;trailer[7]=refSize;
  trailer.writeBigUInt64BE(BigInt(objects.length),8);trailer.writeBigUInt64BE(0n,16);trailer.writeBigUInt64BE(BigInt(offsetTableOffset),24);
  return Buffer.concat([Buffer.from('bplist00'),...objects,offsetTable,trailer]);
}
function plistInteger(value) { return {plistInteger:value}; }
function pascalFixed(value,width) {
  const bytes=Buffer.from(value,'ascii');
  if(bytes.length>width-1) throw new Error(`Alias field exceeds ${width-1} bytes`);
  const field=Buffer.alloc(width);field[0]=bytes.length;bytes.copy(field,1);return field;
}
function aliasV2({volumeName,volCreated,parentCnid,fileName,fileCnid,fileCreated,relativePath,volumePath}) {
  const extras=[
    [0x000e,Buffer.concat([u16(fileName.length),utf16be(fileName)])],
    [0x000f,Buffer.concat([u16(volumeName.length),utf16be(volumeName)])],
    [0x0012,Buffer.from(relativePath,'utf8')],
    [0x0013,Buffer.from(volumePath,'utf8')],
  ].map(([tag,value])=>{
    const tlv=Buffer.concat([u16(tag),u16(value.length),value]);
    return tlv.length%2?Buffer.concat([tlv,Buffer.from([0])]):tlv;
  });
  const end=Buffer.concat([u16(0xffff),u16(0)]);
  const recordSize=150+extras.reduce((n,part)=>n+part.length,0)+end.length;
  const header=Buffer.concat([
    u32(0),u16(recordSize),u16(2),u16(0),pascalFixed(volumeName,28),
    u32(volCreated+2_082_844_800),Buffer.from('H+','ascii'),u16(5),u32(parentCnid),
    pascalFixed(fileName,64),u32(fileCnid),u32(fileCreated+2_082_844_800),u32(0),u32(0),
    i16(-1),i16(-1),u32(0x00000d02),u16(0),Buffer.alloc(10),
  ]);
  if(header.length!==150) throw new Error(`Alias v2 header has unexpected size ${header.length}`);
  return Buffer.concat([header,...extras,end]);
}
function iloc(x,y) { return Buffer.concat([u32(x),u32(y),u32(0xffffffff),u32(0xffff0000)]); }
function dsStoreRecords(appAlias) {
  return [
    ['.','bwsp','blob',binaryPlist([['WindowBounds','{{200, 200}, {600, 360}}'],['ShowToolbar',false],['ShowStatusBar',false],['ShowSidebar',false],['ShowPathbar',false],['ContainerShowSidebar',false],['ShowTabView',false]])],
    ['.','icvp','blob',binaryPlist([
      ['viewOptionsVersion',plistInteger(1)],['backgroundType',plistInteger(2)],['backgroundImageAlias',appAlias],
      ['iconSize',96.0],['gridSpacing',100.0],['textSize',13.0],['arrangeBy','none'],
      ['showIconPreview',true],['showItemInfo',false],['labelOnBottom',true],
      ['backgroundColorRed',0.96],['backgroundColorGreen',0.97],['backgroundColorBlue',0.98],
    ])],
    ['qbase.app','Iloc','blob',iloc(165,175)],
    ['Applications','Iloc','blob',iloc(435,175)],
    ['.','vSrn','long',u32(1)],
  ];
}
function encodeDsRecord([name,code,type,payload]) {
  const filename=utf16be(name);
  const value=type==='blob'?Buffer.concat([u32(payload.length),payload]):payload;
  return Buffer.concat([u32(filename.length/2),filename,fourcc(code),fourcc(type),value]);
}
function encodeBuddyAddress(offset,size) {
  const exponent=Math.log2(size);
  if(!Number.isInteger(exponent)||exponent>31||offset%size!==0) throw new Error('Invalid Buddy allocator block');
  return u32((offset&~0x1f)|exponent);
}
function makeDsStore(records) {
  const sorted=[...records].sort((a,b)=>(a[0]<b[0]?-1:a[0]>b[0]?1:0)||(a[1]<b[1]?-1:a[1]>b[1]?1:0));
  const leafContent=Buffer.concat([u32(0),u32(sorted.length),...sorted.map(encodeDsRecord)]);
  if(leafContent.length>0x1000) throw new Error('DS_Store B-tree leaf exceeds its page size');
  const leaf=Buffer.concat([leafContent,Buffer.alloc(0x1000-leafContent.length)]);
  const dsdb=Buffer.concat([u32(2),u32(0),u32(sorted.length),u32(1),u32(0x1000),Buffer.alloc(12)]);
  const blocks=[{offset:2048,size:2048},{offset:32,size:32},{offset:4096,size:4096}];
  const addresses=Buffer.concat([...blocks.map(block=>encodeBuddyAddress(block.offset,block.size)),...Array.from({length:253},()=>u32(0))]);
  const toc=Buffer.concat([u32(1),Buffer.from([4]),fourcc('DSDB'),u32(1)]);
  const freeLists=Buffer.concat(Array.from({length:32},()=>u32(0)));
  const allocator=Buffer.concat([u32(3),u32(0),addresses,toc,freeLists]);
  if(allocator.length>2048) throw new Error('Buddy allocator root block is too small');
  const rootBlock=Buffer.concat([allocator,Buffer.alloc(2048-allocator.length)]);
  const header=Buffer.concat([u32(1),fourcc('Bud1'),u32(2048),u32(2048),u32(2048),Buffer.alloc(16)]);
  const store=Buffer.alloc(8196);
  header.copy(store,0);dsdb.copy(store,36);rootBlock.copy(store,2052);leaf.copy(store,4100);
  return store;
}
function parseArgs(argv) {
  const out={};
  for(let i=0;i<argv.length;i++){
    const key=argv[i]; if(!['--app','--output','--volname','--stage-only'].includes(key)) throw new Error(`Unknown argument: ${key}`);
    if(!argv[i+1] || argv[i+1].startsWith('--')) throw new Error(`Missing value for ${key}`);
    out[key.slice(2)]=argv[++i];
  }
  if(!out.app || (!out['stage-only'] && (!out.output || !out.volname))) throw new Error('Usage: --app <path> --output <path> --volname <name> [--stage-only <dir>]');
  return out;
}
export async function stage(appPath, stagePath) {
  const app=resolve(appPath), target=resolve(stagePath);
  if (!(await lstat(app)).isDirectory()) throw new Error('app must be a directory');
  await rm(target,{recursive:true,force:true}); await mkdir(target,{recursive:true});
  await cp(app,join(target,'qbase.app'),{recursive:true,dereference:false});
  await symlink('/Applications',join(target,'Applications'));
  await mkdir(join(target,'.background'),{recursive:true});
  await writeFile(join(target,'.background','background.png'),png());
  return target;
}
async function build(args) {
  const staged=await stage(args.app,args['stage-only'] ?? join(await mkdtemp(join(tmpdir(),'qbase-dmg-')),'stage'));
  if(args['stage-only']) { process.stdout.write(`${staged}\n`); return; }
  if(process.platform!=='darwin') throw new Error('DMG creation requires macOS; use --stage-only on other platforms');
  const scratch=await mkdtemp(join(tmpdir(),'qbase-dmg-')); const rw=join(scratch,'rw.dmg'); const mount=join(scratch,'mount'); await mkdir(mount);
  let attached=false;
  try {
    run('hdiutil',['create','-fs','HFS+','-format','UDRW','-volname',args.volname,'-srcfolder',staged,rw]);
    run('hdiutil',['attach',rw,'-readwrite','-noverify','-noautoopen','-mountpoint',mount]); attached=true;
    const background=join(mount,'.background','background.png');
    const fileStat=run('stat',['-f','%i %B',background]).split(/\s+/).map(Number);
    const parentCnid=Number(run('stat',['-f','%i',join(mount,'.background')]));
    const volCreated=Number(run('stat',['-f','%B',mount]));
    const alias=aliasV2({volumeName:args.volname,volCreated,parentCnid,fileName:'background.png',fileCnid:fileStat[0],fileCreated:fileStat[1],relativePath:'.background/background.png',volumePath:`/Volumes/${args.volname}`});
    await writeFile(join(mount,'.DS_Store'),makeDsStore(dsStoreRecords(alias)));
    try { run('SetFile',['-a','V',join(mount,'.background')]); } catch {}
    run('hdiutil',['detach',mount]); attached=false;
    await mkdir(dirname(resolve(args.output)),{recursive:true});
    run('hdiutil',['convert',rw,'-format','UDZO','-imagekey','zlib-level=9','-o',resolve(args.output)]);
  } finally {
    if(attached) { try { run('hdiutil',['detach','-force',mount]); } catch {} }
    await rm(scratch,{recursive:true,force:true});
  }
}
if (process.argv[1] && realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))) {
  build(parseArgs(process.argv.slice(2))).catch(error=>{process.stderr.write(`${error.message}\n`);process.exitCode=1;});
}
export const internals={crc32,png,aliasV2,makeDsStore,dsStoreRecords,binaryPlist};
