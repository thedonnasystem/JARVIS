import sys,re
p=sys.argv[1];t=open(p,encoding='utf-8').read()
old="const tabs=[['ov','Overview','home'],['go','Get paid','cash'],['cl','Clients','users'],['cat','Catalog','menu'],['eng','Engine','mega'],['dem','Demos','phone'],['pr','Pricing','cal'],['tk','To do','list']];"
assert old in t
t=t.replace(old,"const tabs=[['ov','Today','home'],['cl','Clients','users'],['cat','Systems','menu']];")
simple=r"""    ov(){const T=H.clients.map(calc),mrr=T.reduce((a,t)=>a+t.rev,0),cost=T.reduce((a,t)=>a+t.cost,0),paid=H.clients.filter((c,i)=>steps['paid'+i]).length;const todo=H.tasks.map((t,i)=>[t,i]).filter(([t,i])=>!done[i]).slice(0,5);
      return `<h1>Today</h1><p class="sub">${paid} of ${H.clients.length} clients paying.</p>
      <div class="grid g2"><div class="card kpi"><div class="n gold">${money(mrr)}</div><div class="l">A month once everyone is live</div></div><div class="card kpi"><div class="n gold">${money(mrr-cost)}</div><div class="l">You keep</div></div></div>
      <div class="card" style="margin-top:14px"><h2>Next moves</h2>${todo.map(([t,i])=>`<div class="ck" data-k="${i}"><div class="cb"></div><span class="tt">${esc(t)}</span></div>`).join('')||'<div style="color:var(--mut)">All clear.</div>'}</div>`},
    cl(){return `<h1>Clients</h1><p class="sub">Tap "Paying" once their card is on file.</p>${H.clients.map((c,i)=>{const on=!!steps['paid'+i],d=(H.demos||[]).find(x=>x.client===c.short);return `<div class="card" style="margin-top:10px"><div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap"><div style="min-width:0"><b style="font-weight:600">${esc(c.name)}</b><div style="color:var(--mut);font-size:12.5px">${c.base?money(c.base)+'/mo'+(c.usage?' + minutes':''):'price not set'} · ${esc(c.status)}</div></div><button class="chip ${on?'ok':''}" data-s="paid${i}" style="cursor:pointer">${on?'Paying ✓':'Paying?'}</button></div>${c.next?`<div style="font-size:13px;margin-top:8px">Next: <span class="gold">${esc(c.next)}</span></div>`:''}<div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap">${c.base?`<button class="btn sm gold" data-cp="o${i}">Copy offer</button>`:''}${d?`<a class="btn sm" href="${esc(d.url)}" target="_blank" rel="noopener">Open demo</a>`:''}</div></div>`}).join('')}`},
    cat(){return `<h1>Systems</h1><p class="sub">What Donna sells.</p><div class="card">${H.catalog.map(m=>`<div class="row" style="justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid var(--line2)"><div style="min-width:0"><b style="font-weight:500">${esc(m.n)}</b><div style="color:var(--mut);font-size:12.5px">${esc(m.short||m.what)}</div></div><span class="chip gd">${esc(m.price)}</span></div>`).join('')}</div>`},
"""
anchor="    go(){"
assert anchor in t
t=t.replace(anchor,simple+anchor,1)
# later keys override earlier ones in object literal: rename old ov/cl/cat keys so simple ones win
t=t.replace("    ov(){const T=H.clients.map(calc),mrr=T.reduce((a,t)=>a+t.rev,0),cost=T.reduce((a,t)=>a+t.cost,0),free=cost","    ovOld(){const T=H.clients.map(calc),mrr=T.reduce((a,t)=>a+t.rev,0),cost=T.reduce((a,t)=>a+t.cost,0),free=cost",1)
t=t.replace("    cl(){return `<h1>Clients</h1><p class=\"sub\">Every deal","    clOld(){return `<h1>Clients</h1><p class=\"sub\">Every deal",1)
t=t.replace("    cat(){return `<h1>Donna <span class=\"gold\">catalog","    catOld(){return `<h1>Donna <span class=\"gold\">catalog",1)
# copy offer handler only for 'o' keys still works; steps keys like paid0 work with data-s
open(p,'w',encoding='utf-8').write(t);print('ok',t.count('ovOld'),t.count('clOld'),t.count('catOld'))
