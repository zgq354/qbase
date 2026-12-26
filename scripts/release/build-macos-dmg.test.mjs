import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readlink, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import test from 'node:test';
import { internals } from './build-macos-dmg.mjs';

const script=resolve(new URL('./build-macos-dmg.mjs',import.meta.url).pathname);
function uint(data,offset,width){return width===1?data.readUInt8(offset):width===2?data.readUInt16BE(offset):width===4?data.readUInt32BE(offset):Number(data.readBigUInt64BE(offset));}
function decodeUtf16BE(data){const le=Buffer.from(data);for(let i=0;i<le.length;i+=2)[le[i],le[i+1]]=[le[i+1],le[i]];return le.toString('utf16le');}
function parseChunks(data){
  const chunks=[]; let offset=8;
  while(offset<data.length){const length=data.readUInt32BE(offset);const type=data.toString('ascii',offset+4,offset+8);const body=data.subarray(offset+8,offset+8+length);const crc=data.readUInt32BE(offset+8+length);assert.equal(crc,internals.crc32(data.subarray(offset+4,offset+8+length)));chunks.push({type,body});offset+=length+12;}
  return chunks;
}
function parsePlist(data){
  assert.equal(data.toString('ascii',0,8),'bplist00');
  const trailer=data.length-32,offsetSize=data[trailer+6],refSize=data[trailer+7];
  const count=Number(data.readBigUInt64BE(trailer+8)),top=Number(data.readBigUInt64BE(trailer+16)),table=Number(data.readBigUInt64BE(trailer+24));
  const offsets=Array.from({length:count},(_,i)=>uint(data,table+i*offsetSize,offsetSize));
  assert.ok(offsets.every((offset,i)=>offset>=8&&offset<table&&(i===0||offset>offsets[i-1])));
  assert.equal(table+count*offsetSize+32,data.length);
  const readLength=(offset,low)=>{
    if(low<15)return [low,offset+1];
    const marker=data[offset+1];assert.equal(marker>>4,1);const width=2**(marker&15);return [uint(data,offset+2,width),offset+2+width];
  };
  const types=new Map();
  const object=(id)=>{
    const offset=offsets[id],marker=data[offset],kind=marker>>4,low=marker&15;
    if(kind===0&&low===8)return false;if(kind===0&&low===9)return true;
    if(kind===1){const width=2**low;return uint(data,offset+1,width);}
    if(kind===2&&low===3)return data.readDoubleBE(offset+1);
    if(kind===4||kind===5||kind===6){const [length,start]=readLength(offset,low);if(kind===4)return data.subarray(start,start+length);if(kind===5)return data.toString('ascii',start,start+length);return data.toString('utf16le',start,start+length*2).replace(/(?:[\uDC00-\uDFFF])$/u,'');}
    if(kind===13){const [length,start]=readLength(offset,low);const keys=[],values=[];for(let i=0;i<length;i++)keys.push(uint(data,start+i*refSize,refSize));for(let i=0;i<length;i++)values.push(uint(data,start+(length+i)*refSize,refSize));return Object.fromEntries(keys.map((key,i)=>{const name=object(key);types.set(name,data[offsets[values[i]]]);return [name,object(values[i])];}));}
    throw new Error(`unsupported bplist object marker ${marker.toString(16)}`);
  };
  return {value:object(top),types,offsetSize,refSize,offsets,table};
}
function parseAlias(data){
  assert.equal(data.readUInt32BE(0),0);const recordSize=data.readUInt16BE(4);assert.equal(recordSize,data.length);
  assert.equal(data.readUInt16BE(6),2);assert.equal(data.readUInt16BE(8),0);
  const pascal=(offset,width)=>data.toString('ascii',offset+1,offset+1+data[offset]);
  const header={volumeName:pascal(10,28),volCreated:data.readUInt32BE(38),signature:data.toString('ascii',42,44),driveType:data.readUInt16BE(44),parentCnid:data.readUInt32BE(46),fileName:pascal(50,64),fileCnid:data.readUInt32BE(114),fileCreated:data.readUInt32BE(118),type:data.readUInt32BE(122),creator:data.readUInt32BE(126),nlvlFrom:data.readInt16BE(130),nlvlTo:data.readInt16BE(132),volAttrs:data.readUInt32BE(134),volFsId:data.readUInt16BE(138)};
  assert.equal(data.subarray(140,150).length,10);
  const extras=new Map(),padding=[];let offset=150;
  while(offset<data.length){const tag=data.readUInt16BE(offset);const length=data.readUInt16BE(offset+2);offset+=4;if(tag===0xffff){assert.equal(length,0);break;}extras.set(tag,data.subarray(offset,offset+length));offset+=length;if((4+length)%2){padding.push(data[offset]);offset++;}}
  assert.equal(offset,data.length);return {header,extras,padding};
}
function parseDsStore(data){
  assert.equal(data.readUInt32BE(0),1);assert.equal(data.toString('ascii',4,8),'Bud1');
  const rootOffset=data.readUInt32BE(8),rootSize=data.readUInt32BE(12);assert.equal(data.readUInt32BE(16),rootOffset);assert.ok(data.subarray(20,36).every(byte=>byte===0));
  const root=4+rootOffset,count=data.readUInt32BE(root);assert.equal(count,3);assert.equal(data.readUInt32BE(root+4),0);
  const addressTable=Array.from({length:256},(_,i)=>data.readUInt32BE(root+8+i*4));
  const blocks=addressTable.slice(0,3).map(word=>{const exponent=word&31;return {word,offset:word&~0x1f,size:2**exponent};});
  const tocOffset=root+8+256*4,tocCount=data.readUInt32BE(tocOffset);let cursor=tocOffset+4;const toc=new Map();
  let tocNameLength=0,tocKey='';
  for(let i=0;i<tocCount;i++){const nameLength=data.readUInt8(cursor);if(i===0)tocNameLength=nameLength;cursor++;const key=data.toString('ascii',cursor,cursor+nameLength);if(i===0)tocKey=key;cursor+=nameLength;toc.set(key,data.readUInt32BE(cursor));cursor+=4;}
  const freeLists=Array.from({length:32},(_,i)=>data.readUInt32BE(cursor+i*4));
  const dsdbBlock=toc.get('DSDB');assert.equal(dsdbBlock,1);const dsdbStart=4+blocks[dsdbBlock].offset;
  const rootNodeBlock=data.readUInt32BE(dsdbStart),levels=data.readUInt32BE(dsdbStart+4),numRecords=data.readUInt32BE(dsdbStart+8),numNodes=data.readUInt32BE(dsdbStart+12),pageSize=data.readUInt32BE(dsdbStart+16);
  const leafStart=4+blocks[rootNodeBlock].offset;
  let recordOffset=leafStart;assert.equal(data.readUInt32BE(recordOffset),0);const recordCount=data.readUInt32BE(recordOffset+4);recordOffset+=8;assert.equal(recordCount,numRecords);
  const records=new Map(),recordOrder=[];
  for(let i=0;i<recordCount;i++){
    const chars=data.readUInt32BE(recordOffset);recordOffset+=4;const filename=decodeUtf16BE(data.subarray(recordOffset,recordOffset+chars*2));recordOffset+=chars*2;
    const code=data.toString('ascii',recordOffset,recordOffset+4);recordOffset+=4;const type=data.toString('ascii',recordOffset,recordOffset+4);recordOffset+=4;
    const length=type==='blob'?data.readUInt32BE(recordOffset):4;if(type==='blob')recordOffset+=4;const payload=data.subarray(recordOffset,recordOffset+length);recordOffset+=length;
    records.set(`${filename}\0${code}`,{filename,code,type,payload});recordOrder.push(`${filename}\0${code}`);
  }
  return {rootOffset,rootSize,blocks,addressTable,toc,tocNameLength,tocKey,freeLists,rootNodeBlock,levels,numRecords,numNodes,pageSize,records,recordOrder,dsdbStart,leafStart};
}

test('background PNG has valid signature, dimensions, CRC and decodable IDAT',()=>{
  const data=internals.png();assert.deepEqual(data.subarray(0,8),Buffer.from([137,80,78,71,13,10,26,10]));
  const chunks=parseChunks(data);const ihdr=chunks.find(c=>c.type==='IHDR').body;
  assert.equal(ihdr.readUInt32BE(0),600);assert.equal(ihdr.readUInt32BE(4),360);
  const raw=inflateSync(Buffer.concat(chunks.filter(c=>c.type==='IDAT').map(c=>c.body)));
  assert.equal(raw.length,360*(600*4+1));assert.ok(raw.includes(31));
});
test('Bud1, DSDB, Iloc, binary plists and Alias v2 round-trip exact fields and offsets',()=>{
  const aliasBytes=internals.aliasV2({volumeName:'qbase',volCreated:1_000,parentCnid:9,fileName:'background.png',fileCnid:42,fileCreated:1_234,relativePath:'.background/background.pngx',volumePath:'/Volumes/qbase'});
  assert.equal(aliasBytes.length,150+2+Buffer.byteLength('background.png','utf16le')+4+2+Buffer.byteLength('qbase','utf16le')+4+Buffer.byteLength('.background/background.pngx')+4+1+Buffer.byteLength('/Volumes/qbase')+4+4);
  const alias=parseAlias(aliasBytes);assert.deepEqual(alias.header,{volumeName:'qbase',volCreated:1_000+2_082_844_800,signature:'H+',driveType:5,parentCnid:9,fileName:'background.png',fileCnid:42,fileCreated:1_234+2_082_844_800,type:0,creator:0,nlvlFrom:-1,nlvlTo:-1,volAttrs:0x00000d02,volFsId:0});
  assert.equal(alias.extras.get(0x000e).readUInt16BE(0),'background.png'.length);assert.equal(decodeUtf16BE(alias.extras.get(0x000e).subarray(2)),'background.png');
  assert.equal(alias.extras.get(0x000f).readUInt16BE(0),'qbase'.length);assert.equal(decodeUtf16BE(alias.extras.get(0x000f).subarray(2)),'qbase');
  assert.equal(alias.extras.get(0x0012).toString(),'.background/background.pngx');assert.equal(alias.extras.get(0x0013).toString(),'/Volumes/qbase');
  assert.deepEqual(alias.padding,[0]);
  assert.deepEqual([...alias.extras.keys()],[0x000e,0x000f,0x0012,0x0013]);

  const storeBytes=internals.makeDsStore(internals.dsStoreRecords(aliasBytes));const store=parseDsStore(storeBytes);
  assert.equal(store.rootOffset,2048);assert.equal(store.rootSize,2048);assert.equal(store.blocks.length,3);assert.equal(store.addressTable.length,256);
  assert.deepEqual(store.blocks.map(({offset,size})=>[offset,size]),[[2048,2048],[32,32],[4096,4096]]);
  assert.deepEqual(store.addressTable.slice(3),Array(253).fill(0));
  for(const block of store.blocks)assert.equal(block.word,(block.offset&~0x1f)|Math.log2(block.size));
  assert.equal(store.tocNameLength,4);assert.equal(store.tocKey,'DSDB');assert.equal(store.toc.get('DSDB'),1);assert.equal(store.freeLists.length,32);assert.ok(store.freeLists.every(value=>value===0));
  assert.equal(store.dsdbStart,36);assert.equal(store.leafStart,4100);assert.equal(store.rootNodeBlock,2);assert.equal(store.leafStart,4+store.blocks[store.rootNodeBlock].offset);
  assert.equal(store.records.get('.\0vSrn').payload.readUInt32BE(0),1);assert.equal(store.numRecords,5);assert.equal(store.pageSize,0x1000);assert.equal(storeBytes.length,8196);
  assert.deepEqual(store.recordOrder,[...store.recordOrder].sort((a,b)=>a<b?-1:a>b?1:0));
  assert.equal(store.levels,0);assert.equal(store.numRecords,5);assert.equal(store.numNodes,1);assert.equal(store.pageSize,0x1000);
  for(const [name,x,y] of [['qbase.app',165,175],['Applications',435,175]]){
    const payload=store.records.get(`${name}\0Iloc`).payload;assert.equal(payload.length,16);
    assert.deepEqual([payload.readUInt32BE(0),payload.readUInt32BE(4),payload.readUInt32BE(8),payload.readUInt32BE(12)],[x,y,0xffffffff,0xffff0000]);
  }
  const bwsp=parsePlist(store.records.get('.\0bwsp').payload);assert.equal(bwsp.value.WindowBounds,'{{200, 200}, {600, 360}}');assert.equal(bwsp.value.ContainerShowSidebar,false);assert.equal(bwsp.value.ShowTabView,false);
  const icvpPlist=parsePlist(store.records.get('.\0icvp').payload);const icvp=icvpPlist.value;
  assert.equal(icvp.backgroundType,2);assert.deepEqual(icvp.backgroundImageAlias,aliasBytes);assert.equal(icvp.iconSize,96);assert.equal(icvp.gridSpacing,100);assert.equal(icvp.textSize,13);
  assert.equal(icvpPlist.types.get('viewOptionsVersion')>>4,1);assert.equal(icvpPlist.types.get('backgroundType')>>4,1);
  for(const key of ['iconSize','gridSpacing','textSize','backgroundColorRed','backgroundColorGreen','backgroundColorBlue'])assert.equal(icvpPlist.types.get(key),0x23,`${key} must be a binary plist float64`);
  assert.equal(icvp.arrangeBy,'none');assert.equal(icvp.showIconPreview,true);assert.equal(icvp.showItemInfo,false);assert.equal(icvp.labelOnBottom,true);
  assert.equal(icvp.backgroundColorRed,0.96);assert.equal(icvp.backgroundColorGreen,0.97);assert.equal(icvp.backgroundColorBlue,0.98);
});
test('bplist00 offset and object reference integer widths grow with encoded content',()=>{
  const small=parsePlist(internals.binaryPlist([['x','y']]));assert.equal(small.offsetSize,1);assert.equal(small.refSize,1);
  const medium=parsePlist(internals.binaryPlist([['long','x'.repeat(400)],['z','y']]));assert.equal(medium.offsetSize,2);assert.equal(medium.refSize,1);
  const large=parsePlist(internals.binaryPlist([['long','x'.repeat(70_000)],['z','y']]));assert.equal(large.offsetSize,4);assert.equal(large.refSize,1);
  const many=parsePlist(internals.binaryPlist(Array.from({length:130},(_,i)=>[`k${i}`,i])));assert.equal(many.refSize,2);assert.equal(many.value.k129,129);
});
test('--stage-only creates app bundle, Applications link and background artwork',async()=>{
  const root=await mkdtemp(join(tmpdir(),'qbase-stage-test-'));
  try{
    const app=join(root,'input.app');await mkdir(app);await writeFile(join(app,'Contents.txt'),'fixture');
    const output=join(root,'output');const run=spawnSync(process.execPath,[script,'--app',app,'--stage-only',output],{encoding:'utf8'});
    assert.equal(run.status,0,run.stderr);assert.equal(await readlink(join(output,'Applications')),'/Applications');
    assert.equal((await lstat(join(output,'qbase.app'))).isDirectory(),true);assert.ok((await lstat(join(output,'.background','background.png'))).isFile());
  }finally{await rm(root,{recursive:true,force:true});}
});
