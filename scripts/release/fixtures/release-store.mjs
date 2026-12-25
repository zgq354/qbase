import { sha256 } from "../ui.mjs";
import fixture from "./e608a4c.json" with {type:"json"};

export function legacyStore() {
  const objects = new Map();
  const v1 = {...fixture};
  for (const key of Object.keys(v1).filter(key=>key.includes("-"))) {
    const bytes = Buffer.from(key);
    v1[key] = sha256(bytes);
    objects.set("objects/"+v1[key]+(key.startsWith("win")?".zip":".tar.gz"),bytes);
  }
  const one = "channels/preview.json";
  objects.set(one,Buffer.from(JSON.stringify(v1)));
  return { objects, v1, one };
}
