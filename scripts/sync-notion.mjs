import {readFile,writeFile,rename,copyFile,mkdir,access} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
const categories=['最新記事','人気・注目記事','異分野からの応用候補','エンジニア向けコラム'];
const fields={'タイトル':'title','Qiita記事ID':'rich_text','URL':'url','分類':'select','タグ':'multi_select','収集日':'date','公開日':'date','更新日':'date','指標確認日':'date','要約':'rich_text','用途・実践ポイント':'rich_text','前提・注意点':'rich_text','いいね数':'number','ストック数':'number'};
const text=p=>(p?.title??p?.rich_text??[]).map(x=>x.plain_text??x.text?.content??'').join('');
const date=p=>p?.date?.start?.slice(0,10)??null;
export function convert(page){
  const p=page.properties;
  if(!p)throw Error('Notion returned an entry without properties');
  return {id:text(p['Qiita記事ID']).trim(),title:text(p['タイトル']),url:p.URL?.url??null,category:p['分類']?.select?.name??null,tags:(p['タグ']?.multi_select??[]).map(t=>t.name),collected:date(p['収集日']),published:date(p['公開日']),updated:date(p['更新日']),summary:text(p['要約']),use:text(p['用途・実践ポイント']),caveat:text(p['前提・注意点']),likes:p['いいね数']?.number??null,stocks:p['ストック数']?.number??null,metricsDate:date(p['指標確認日'])};
}
export function validate(articles,previous){
  if(!articles.length)throw Error('Empty collection: keeping the published site');
  const ids=new Set();
  for(const [index,a] of articles.entries()){
    const label='Article #'+(index+1)+(/^[a-f0-9]{20}$/.test(a.id)?' (Qiita '+a.id+')':'');
    if(!/^[a-f0-9]{20}$/.test(a.id))throw Error(label+': Qiita記事ID is missing or invalid (length '+(a.id?.length??0)+')');
    if(ids.has(a.id))throw Error(label+': duplicate Qiita記事ID');
    if(!a.title)throw Error(label+': タイトル is missing');
    if(!categories.includes(a.category))throw Error(label+': 分類 is missing or invalid');
    ids.add(a.id);
    const u=new URL(a.url);
    if(u.protocol!=='https:'||u.hostname!=='qiita.com'||u.username||u.password||!/^\/[^/]+\/items\/[a-f0-9]{20}$/.test(u.pathname)||u.pathname.split('/').at(-1)!==a.id||u.search||u.hash)throw Error('Invalid Qiita URL');
    if(!Array.isArray(a.tags)||a.tags.length<1||a.tags.length>5||a.tags.some(t=>typeof t!=='string'||!t))throw Error('Expected 1–5 tags');
    for(const k of ['collected','published','updated','metricsDate'])if(a[k]!==null&&!/^\d{4}-\d{2}-\d{2}$/.test(a[k]))throw Error('Invalid date');
    for(const k of ['likes','stocks'])if(a[k]!==null&&(!Number.isFinite(a[k])||a[k]<0))throw Error('Invalid metric');
  }
  if(previous.articles.some(a=>!ids.has(a.id)))throw Error('Existing articles are missing. Check permissions, pagination or archived rows; deployment stopped');
}
export async function readAll(api,source){
  const rows=[],cursors=new Set();let cursor;
  do{
    const r=await api(`/data_sources/${source}/query`,{page_size:100,sorts:[{property:'Qiita記事ID',direction:'ascending'}],...(cursor?{start_cursor:cursor}:{})});
    if(!Array.isArray(r.results)||typeof r.has_more!=='boolean')throw Error('Invalid paginated response');
    rows.push(...r.results);
    if(!r.has_more)break;
    if(!r.next_cursor||cursors.has(r.next_cursor))throw Error('Missing or repeated pagination cursor');
    cursor=r.next_cursor;cursors.add(cursor);
    if(cursors.size>1000)throw Error('Unexpected collection size');
  }while(true);
  return rows;
}
export function makeApi(token,fetcher=fetch){
  return async(path,body)=>{
    for(let attempt=0;attempt<4;attempt++){
      const r=await fetcher(`https://api.notion.com/v1${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`,'Notion-Version':'2026-12-01','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(45000)});
      if(r.ok)return r.json();
      if((r.status===429||r.status>=500)&&attempt<3){await new Promise(ok=>setTimeout(ok,Math.min(30000,1000*(Number(r.headers.get('retry-after'))||2**attempt))));continue;}
      throw Error(`Notion API HTTP ${r.status}. Check the token and access to Qiita日次収集. Response body is not logged`);
    }
  };
}
async function exists(p){try{await access(p);return true;}catch{return false;}}
export async function main(){
  const token=process.env.NOTION_TOKEN,source=process.env.NOTION_DATA_SOURCE_ID;
  if(!token||!source||! /^[a-f0-9-]{32,36}$/i.test(source))throw Error('Set NOTION_TOKEN and NOTION_DATA_SOURCE_ID in GitHub Actions');
  const root=await exists('index.html')?'.':await exists('dist/index.html')?'dist':null;
  if(!root)throw Error('Cannot find the existing index.html');
  const api=makeApi(token),schema=await api(`/data_sources/${source}`);
  for(const [name,type]of Object.entries(fields))if(schema.properties?.[name]?.type!==type)throw Error(`Unexpected Notion property: ${name}`);
  const old=JSON.parse(await readFile(join(root,'articles.json'),'utf8'));
  if(!Array.isArray(old.articles)||!old.articles.length)throw Error('Missing existing article baseline');
  const converted=(await readAll(api,source)).map(convert);
  const isEmpty=a=>Object.values(a).every(v=>v===null||v===''||(Array.isArray(v)&&v.length===0));
  const emptyCount=converted.filter(isEmpty).length;
  console.log('Notion rows: '+converted.length+'; completely empty draft rows ignored: '+emptyCount);
  const articles=converted.filter(a=>!isEmpty(a)).sort((a,b)=>a.id.localeCompare(b.id));
  if(articles.some(a=>!a.id))console.log(JSON.stringify({missingIdRows:articles.filter(a=>!a.id).map(a=>({titlePresent:!!a.title,urlPresent:!!a.url,classified:!!a.category,tags:a.tags.length}))}));
  validate(articles,old);
  const before=[...old.articles].sort((a,b)=>a.id.localeCompare(b.id));
  const changed=JSON.stringify(articles)!==JSON.stringify(before);
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const data={exportedAt:changed?today:old.exportedAt,articles};
  if(changed){const file=join(root,'articles.json');await writeFile(file+'.next',JSON.stringify(data,null,2)+'\n');await rename(file+'.next',file);}
  await mkdir('_site',{recursive:true});
  for(const file of ['index.html','style.css','readability.css','app.mjs','library.mjs','articles.json'])await copyFile(join(root,file),join('_site',file));
  const html=await readFile('_site/index.html','utf8');
  await writeFile('_site/index.html',html.replace('収録データは表示の更新日時点。Notionへの追加は自動反映されません。','Notionの収集結果を定期的に反映しています。収録時点は上部のデータ更新日をご確認ください。'));
  await writeFile('_site/.nojekyll','');
  if(process.env.GITHUB_OUTPUT)await writeFile(process.env.GITHUB_OUTPUT,`changed=${changed}\n`,{flag:'a'});
  console.log(`Validated ${articles.length} articles; changed=${changed}. Only public article fields are exported.`);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});

