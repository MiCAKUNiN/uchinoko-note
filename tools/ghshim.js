// 管理人用ページ：保存先を「非公開のGitHubリポジトリ」にする（元のページが使う claude.use('db') の代わり）
// ・ログイン：GitHubのトークン（この端末に記憶）＋ 管理パスワード（毎回。どこにも保存しない）
// ・合言葉（passkeys）と公開版の鍵（sitekey）は、管理パスワードが無いと開けない形でリポジトリに置く
//   （公開鍵で封をして保存。開ける秘密鍵は管理パスワードで暗号化して lock.json に置く）
(()=>{
const CFG=__GH_CFG__;            // {owner, repo, branch}
const SEALED=new Set(['passkeys','sitekey']);
const API='https://api.github.com';
const TK='uchinoko-gh-token';
const enc=new TextEncoder(), dec=new TextDecoder();
const b64e=u=>{u=new Uint8Array(u); let s=''; for(let i=0;i<u.length;i+=0x8000)s+=String.fromCharCode(...u.subarray(i,i+0x8000)); return btoa(s)};
const b64d=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const utf8b64=s=>b64e(enc.encode(s)), b64utf8=s=>dec.decode(b64d(s.replace(/\n/g,'')));
const fileOf=(col,id)=>`db/${col}/${String(id).replace(/~/g,'@')}.json`;
const idOf=f=>f.replace(/\.json$/,'').replace(/@/g,'~');

let token=null, priv=null, pub=null;
const store=new Map();   // col -> Map(id -> data)
const shas=new Map();    // path -> sha
const subs=new Map();    // col -> Set(fn)

async function gh(method,path,body){
  const r=await fetch(API+path,{method,headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},body:body?JSON.stringify(body):undefined,cache:'no-store'});
  if(r.status===404&&method==='GET')return null;
  if(!r.ok){const e=new Error('GitHub '+r.status); e.status=r.status; try{e.info=await r.json()}catch(_){} throw e}
  return r.status===204?null:r.json();
}
const repoPath=p=>`/repos/${CFG.owner}/${CFG.repo}${p}`;

// ---- 封（公開鍵で閉じ、秘密鍵で開く） ----
const RSA={name:'RSA-OAEP',hash:'SHA-256'};
async function seal(obj){
  const k=crypto.getRandomValues(new Uint8Array(32)), iv=crypto.getRandomValues(new Uint8Array(12));
  const ak=await crypto.subtle.importKey('raw',k,'AES-GCM',false,['encrypt']);
  const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv},ak,enc.encode(JSON.stringify(obj)));
  const wk=await crypto.subtle.encrypt(RSA,pub,k);
  return {_sealed:1,k:b64e(wk),iv:b64e(iv),ct:b64e(ct)};
}
async function unseal(d){
  if(!d||!d._sealed)return d;
  const k=await crypto.subtle.decrypt(RSA,priv,b64d(d.k));
  const ak=await crypto.subtle.importKey('raw',k,'AES-GCM',false,['decrypt']);
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:b64d(d.iv)},ak,b64d(d.ct))));
}
async function pwKey(pw,salt,iter,use){
  const base=await crypto.subtle.importKey('raw',enc.encode(pw),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:iter,hash:'SHA-256'},base,{name:'AES-GCM',length:256},false,use);
}

// ---- 書き込みは1つずつ順番に（同時に書くとGitHub側でぶつかるため） ----
let q=Promise.resolve();
const queue=fn=>{const p=q.then(fn,fn); q=p.catch(()=>{}); return p};
async function putFile(path,text,msg){
  return queue(async()=>{
    for(let tries=0;;tries++){
      try{
        const r=await gh('PUT',repoPath('/contents/'+encodeURI(path)),{message:msg,content:utf8b64(text),branch:CFG.branch,...(shas.get(path)?{sha:shas.get(path)}:{})});
        shas.set(path,r.content.sha); return;
      }catch(e){
        if((e.status===409||e.status===422)&&tries<2){ const cur=await gh('GET',repoPath('/contents/'+encodeURI(path)+'?ref='+CFG.branch)); if(cur)shas.set(path,cur.sha); else shas.delete(path); continue }
        throw e;
      }
    }
  });
}
async function delFile(path,msg){
  return queue(async()=>{
    if(!shas.get(path)){const cur=await gh('GET',repoPath('/contents/'+encodeURI(path)+'?ref='+CFG.branch)); if(!cur)return; shas.set(path,cur.sha)}
    await gh('DELETE',repoPath('/contents/'+encodeURI(path)),{message:msg,sha:shas.get(path),branch:CFG.branch}); shas.delete(path);
  });
}

// ---- 最初に全部読み込む ----
async function loadAll(prog){
  const br=await gh('GET',repoPath('/branches/'+CFG.branch));
  if(!br)throw Object.assign(new Error('nobranch'),{status:404});
  const tree=await gh('GET',repoPath('/git/trees/'+br.commit.sha+'?recursive=1'));
  const files=tree.tree.filter(t=>t.type==='blob'&&/^db\/.+\.json$/.test(t.path));
  let done=0;
  const one=async t=>{
    const b=await gh('GET',repoPath('/git/blobs/'+t.sha));
    const m=t.path.match(/^db\/(.+)\/([^/]+)$/); const col=m[1], id=idOf(m[2]);
    let data=JSON.parse(b64utf8(b.content));
    if(SEALED.has(col))data=await unseal(data);
    if(!store.has(col))store.set(col,new Map()); store.get(col).set(id,data); shas.set(t.path,t.sha);
    prog(++done,files.length);
  };
  for(let i=0;i<files.length;i+=8)await Promise.all(files.slice(i,i+8).map(one));
}

// ---- 元のページが使う呼び出し（Firestore風）に答える ----
const clone=v=>v===undefined?undefined:JSON.parse(JSON.stringify(v));
const snap=rows=>({docs:rows.map(([id,v])=>({id,exists:true,data:()=>clone(v)})),size:rows.length,empty:!rows.length});
const rowsOf=col=>[...(store.get(col)||new Map()).entries()];
function notify(col){ const s=subs.get(col); if(s)setTimeout(()=>s.forEach(fn=>{try{fn()}catch(_){}}),0) }
async function write(col,id,data){
  if(!store.has(col))store.set(col,new Map());
  store.get(col).set(id,clone(data)); notify(col);
  const body=SEALED.has(col)?await seal(data):data;
  await putFile(fileOf(col,id),JSON.stringify(body),`保存: ${col}/${id}`);
}
function col(name,opt={}){
  const rows=()=>{ let r=rowsOf(name);
    if(opt.filt)r=r.filter(([,v])=>opt.filt(v));
    if(opt.ord){const [f,d]=opt.ord; r.sort((a,b)=>{const x=a[1][f]??'', y=b[1][f]??''; return (x<y?-1:x>y?1:0)*(d==='desc'?-1:1)})}
    if(opt.lim)r=r.slice(0,opt.lim);
    return r };
  const q={
    orderBy:(f,d)=>col(name,{...opt,ord:[f,d||'asc']}),
    limit:n=>col(name,{...opt,lim:n}),
    where:(f,op,val)=>col(name,{...opt,filt:v=>(!opt.filt||opt.filt(v))&&(op==='=='?v[f]===val:op==='in'?(val||[]).includes(v[f]):true)}),
    get:async()=>snap(rows()),
    onSnapshot:(cb,err)=>{ const fn=()=>cb(snap(rows())); if(!subs.has(name))subs.set(name,new Set()); subs.get(name).add(fn); setTimeout(fn,0); return()=>subs.get(name).delete(fn) },
    doc:id=>{ id=id||Math.random().toString(36).slice(2,12)+Date.now().toString(36);
      return {id,
        get:async()=>{const v=(store.get(name)||new Map()).get(id); return {exists:v!==undefined,id,data:()=>clone(v)}},
        set:async(d,o)=>{const cur=(store.get(name)||new Map()).get(id); await write(name,id,o&&o.merge&&cur?{...cur,...d}:d)},
        update:async d=>{const cur=(store.get(name)||new Map()).get(id); if(cur===undefined)throw {code:'not_found'}; await write(name,id,{...cur,...d})},
        delete:async()=>{ const m=store.get(name); if(m&&m.delete(id))notify(name); await delFile(fileOf(name,id),`削除: ${name}/${id}`) },
        onSnapshot:(cb)=>{ const fn=()=>{const v=(store.get(name)||new Map()).get(id); cb({exists:v!==undefined,id,data:()=>clone(v)})}; if(!subs.has(name))subs.set(name,new Set()); subs.get(name).add(fn); setTimeout(fn,0); return()=>subs.get(name).delete(fn)} } }
  };
  return q;
}
const db={collection:n=>col(n)};
const user={canEdit:async()=>!!token, id:async()=>'owner', name:async()=>CFG.owner};

// ---- ログイン画面 ----
const css=`#ghl{position:fixed;inset:0;z-index:99999;display:grid;place-items:center;padding:24px;background:#0f0a1a;color:#f5f2ff;font-family:"Noto Sans JP","Hiragino Sans",sans-serif;overflow:auto}
#ghl form{width:min(380px,100%);display:grid;gap:12px}#ghl h1{margin:0;font-size:20px;text-align:center}#ghl p{margin:0;font-size:13px;line-height:1.7;color:#cdc4ea}
#ghl label{font-size:13px;display:grid;gap:6px}#ghl input{height:48px;border-radius:12px;border:1px solid rgba(185,139,255,.45);background:rgba(255,255,255,.06);color:#fff;font-size:16px;padding:0 14px;outline:none}
#ghl input:focus{border-color:#b98bff}#ghl button{height:50px;border:0;border-radius:14px;background:linear-gradient(120deg,#6d28d9,#c026d3);color:#fff;font-size:15px;font-weight:700;cursor:pointer}
#ghl button:disabled{opacity:.6}#ghl .e{color:#ff9fb6;min-height:1.2em;font-size:13px;text-align:center}#ghl .s{background:none;border:0;color:#b9a8e6;font-size:12px;height:auto;text-decoration:underline}`;
function screen(html){ let w=document.getElementById('ghl'); if(!w){w=document.createElement('div'); w.id='ghl'; document.documentElement.appendChild(w)} w.innerHTML=`<style>${css}</style>`+html; return w }
const waitBody=()=>new Promise(r=>document.body?r():addEventListener('DOMContentLoaded',r));

async function login(){
  await waitBody();
  let last='';
  for(;;){
    token=localStorage.getItem(TK);
    const w=screen(`<form><h1>管理人ログイン</h1>
<p>保存先：非公開リポジトリ <b>${CFG.owner}/${CFG.repo}</b></p>
${token?'':'<label>GitHubのトークン（github_pat_ で始まる文字。この端末に記憶します）<input name="t" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="github_pat_…" required></label>'}
<label>管理パスワード（どこにも保存しません）<input name="p" type="password" autocomplete="current-password" required></label>
<button>ひらく</button><p class="e" role="status"></p>${token?'<button type="button" class="s" data-x>トークンを入れ直す</button>':''}</form>`);
    const f=w.querySelector('form'), e=w.querySelector('.e'), bt=w.querySelector('button'); e.textContent=last; last='';
    const x=w.querySelector('[data-x]');
    const r=await new Promise(ok=>{ if(x)x.onclick=()=>{localStorage.removeItem(TK); ok(null)}; f.onsubmit=ev=>{ev.preventDefault(); ok({t:f.t?f.t.value.replace(/\s+/g,''):token,p:f.p.value})}});
    if(!r)continue;   // トークンを入れ直す
    if(!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(r.t||'')){ last='トークンの形ではありません。github_pat_ で始まる文字を、GitHubの📋ボタンでコピーして貼ってください（今の長さ：'+String(r.t||'').length+'文字）'; localStorage.removeItem(TK); continue }
    bt.disabled=true; e.textContent='確かめています…'; token=r.t;
    try{
      const lockF=await gh('GET',repoPath('/contents/lock.json?ref='+CFG.branch));
      if(!lockF){ if(!(await firstSetup(r.p,e))){last=e.textContent; continue} }
      else{
        const L=JSON.parse(b64utf8(lockF.content));
        try{ const k=await pwKey(r.p,b64d(L.salt),L.iter,['decrypt']);
          const pk=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64d(L.iv)},k,b64d(L.priv));
          priv=await crypto.subtle.importKey('pkcs8',pk,RSA,false,['decrypt']);
          pub=await crypto.subtle.importKey('spki',b64d(L.pub),RSA,false,['encrypt']);
        }catch(_){ last='管理パスワードが違います'; continue }
      }
      localStorage.setItem(TK,token);
      e.textContent='読み込んでいます…';
      await loadAll((n,t)=>{e.textContent=`読み込んでいます… ${n} / ${t}`});
      w.remove(); return;
    }catch(err){
      last=err.status===401?'トークンが違うか、期限が切れています':err.status===404||err.status===403?'リポジトリが見つからないか、トークンに読み書きの許可がありません':'読み込めませんでした（'+(err.message||err)+'）';
      if(err.status===401){localStorage.removeItem(TK)}
    }
  }
}
// 初めて：管理パスワードを決めて、鍵の組を作る（秘密鍵は管理パスワードで暗号化して lock.json に置く）
async function firstSetup(pw,e){
  if(pw.length<10){e.textContent='初回の設定です。管理パスワードは10文字以上にしてください'; return false}
  if(prompt('初回の設定です。確認のため、同じ管理パスワードをもう一度入れてください')!==pw){e.textContent='2回の入力が違いました'; return false}
  const kp=await crypto.subtle.generateKey({...RSA,modulusLength:3072,publicExponent:new Uint8Array([1,0,1])},true,['encrypt','decrypt']);
  const salt=crypto.getRandomValues(new Uint8Array(16)), iv=crypto.getRandomValues(new Uint8Array(12)), iter=600000;
  const k=await pwKey(pw,salt,iter,['encrypt']);
  const pk=await crypto.subtle.exportKey('pkcs8',kp.privateKey), sp=await crypto.subtle.exportKey('spki',kp.publicKey);
  const L={v:1,alg:'RSA-OAEP-3072/SHA-256 + AES-GCM, PBKDF2-SHA256',salt:b64e(salt),iter,iv:b64e(iv),priv:b64e(await crypto.subtle.encrypt({name:'AES-GCM',iv},k,pk)),pub:b64e(sp)};
  await putFile('lock.json',JSON.stringify(L,null,1),'管理パスワードの錠を作成');
  priv=kp.privateKey; pub=kp.publicKey; return true;
}

const ready=login();
window.claude={use:async n=>{ await ready;
  if(n==='db')return db;
  if(n==='user')return user;
  if(n==='mcp')return {callTool:async()=>true};   // 公開版の更新は GitHub Actions が保存のたびに行う
  return null }};
})();
