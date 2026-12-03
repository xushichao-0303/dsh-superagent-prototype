const BASE='http://172.10.0.90:3000', API=BASE+'/api/v1'
const TOKEN=process.env.GITEA_TOKEN, AGENT=process.env.AGENT_TOKEN
const O='xushichao', R='dsh-probe'
const call=async(m,p,t=TOKEN)=>{const r=await fetch(API+p,{method:m,headers:{Authorization:'token '+t,'Content-Type':'application/json'}});const x=await r.text();let j=null;try{j=x?JSON.parse(x):null}catch{j=x}return{status:r.status,json:j}}
const n=await call('GET',`/repos/${O}/${R}/notifications?all=true`,AGENT)
console.log('repo notifications count',Array.isArray(n.json)?n.json.length:n.status)
for(const t of (n.json||[]).slice(0,3)) console.log(JSON.stringify({id:t.id,unread:t.unread,updated_at:t.updated_at,subject:t.subject}))
const g=await call('GET','/notifications?all=true',AGENT)
console.log('global count',Array.isArray(g.json)?g.json.length:g.status)
const c=await call('GET',`/repos/${O}/${R}/issues/1/comments`)
const cm=Array.isArray(c.json)?c.json[0]:null
console.log('issue comment keys:',cm?Object.keys(cm).join(','):'none')
console.log('issue comment sample:',cm?JSON.stringify({id:cm.id,user:cm.user&&cm.user.login,body:cm.body,created_at:cm.created_at,updated_at:cm.updated_at,html_url:cm.html_url,pull_request_url:cm.pull_request_url}):'none')
const i=await call('GET',`/repos/${O}/${R}/issues/1`)
const ij=i.json||{}
console.log('issue keys:',Object.keys(ij).join(','))
console.log('issue sample:',JSON.stringify({number:ij.number,state:ij.state,title:ij.title,user:ij.user&&ij.user.login,created_at:ij.created_at,html_url:ij.html_url,pull_request:ij.pull_request,comments:ij.comments}))
const pr=await call('GET',`/repos/${O}/${R}/pulls/2`)
console.log('pull review_comments:',pr.json?.review_comments,'merged:',pr.json?.merged,'base:',JSON.stringify(pr.json?.base),'head:',JSON.stringify(pr.json?.head))