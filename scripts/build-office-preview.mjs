import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
async function bundle(entry,define={}){
  const result=await build({entryPoints:['src/lib/office-preview/'+entry+'.js'],bundle:true,minify:true,write:false,target:'es2021',platform:'browser',format:entry==='parser'?'iife':'esm',define,legalComments:'inline'});
  const bytes=result.outputFiles[0].contents;
  const name='office-'+entry+'-'+createHash('sha256').update(bytes).digest('hex').slice(0,12)+'.js';
  for(const dir of (entry==='card'?['static/assets']:['static/static','backend/open_webui/static']))await writeFile(dir+'/'+name,bytes);
  return name;
}
const parser=await bundle('parser');
const card=await bundle('card',{PARSER_ASSET:JSON.stringify('/static/'+parser)});
const html=await readFile('src/app.html','utf8');
const tag=/<script type="module" src="\/(?:assets|static)\/office-card-[a-f0-9]{12}\.js"><\/script>/g;
if ([...html.matchAll(tag)].length!==1) throw Error('Expected one Office preview module in src/app.html');
await writeFile('src/app.html',html.replace(tag,'<script type="module" src="/assets/'+card+'"></script>'));
console.log(parser,card);