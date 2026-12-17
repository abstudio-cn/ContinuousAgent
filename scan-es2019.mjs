import fs from 'node:fs';
const dir = 'C:/Users/abstudio/Documents/ContinuousAgent/dist/public/client/';
let files = 0, hit = 0;
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
  files++;
  const t = fs.readFileSync(dir + f, 'utf8');
  const a = (t.match(/\?\./g) || []).length;
  const b = (t.match(/\?\?/g) || []).length;
  if (a + b) { hit += a + b; console.log(f + ' optional=' + a + ' nullish=' + b); }
}
console.log('文件 ' + files + ' 个，?./?? 命中 ' + hit);
