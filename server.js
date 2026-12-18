// Run: node server.js  (Node 24+, no packages needed)
const http=require('http'),fs=require('fs'),crypto=require('crypto'),{DatabaseSync}=require('node:sqlite');
const db=new DatabaseSync('dairy.db');
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT,phone TEXT UNIQUE,address TEXT,pass TEXT,role TEXT DEFAULT 'customer',khata_ok INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id INTEGER REFERENCES users,expires INTEGER);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY,name TEXT,unit TEXT,price REAL,stock REAL,image TEXT,active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users,date TEXT,total REAL,payment TEXT,address TEXT,items TEXT,status TEXT DEFAULT 'Pending');
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users,date TEXT,type TEXT,product_id INTEGER,qty REAL,amount REAL,note TEXT,order_id INTEGER);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);`);
const all=(s,...a)=>db.prepare(s).all(...a),get=(s,...a)=>db.prepare(s).get(...a),run=(s,...a)=>db.prepare(s).run(...a);
for(const [k,v] of Object.entries({name:'Bhagwati Dairy Production',tagline:'Freshness, Purity & Quality in Every Drop.',address:'Nepal',phone:'',about:'We supply fresh milk and dairy products to our neighbours.',logo:''}))run('INSERT OR IGNORE INTO settings VALUES(?,?)',k,v);
const hash=(p,s=crypto.randomBytes(16).toString('hex'))=>s+':'+crypto.scryptSync(p,s,64).toString('hex');
const verify=(p,h)=>crypto.timingSafeEqual(Buffer.from(hash(p,h.split(':')[0])),Buffer.from(h));
if(!get("SELECT 1 FROM users WHERE role='admin'")){
  const phone=process.env.ADMIN_PHONE||'9800000000',pw=process.env.ADMIN_PASSWORD||crypto.randomBytes(6).toString('hex');
  run("INSERT INTO users(name,phone,pass,role) VALUES('Owner',?,?,'admin')",phone,hash(pw));
  console.log(`ADMIN LOGIN (write this down) phone: ${phone} password: ${pw}`);
}
const today=()=>new Date(Date.now()+345*60000).toISOString().slice(0,10); // Nepal time
const need=(ok,msg)=>{if(!ok)throw new Error(msg)};
const num=(v,msg)=>{v=Number(v);need(Number.isFinite(v)&&v>0,msg);return Math.round(v*100)/100};
const tx=f=>{db.exec('BEGIN');try{const r=f();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}};
const take=(id,qty)=>{const p=get('SELECT * FROM products WHERE id=? AND active=1',id);need(p,'Product not available');need(p.stock>=qty,`Only ${p.stock} ${p.unit} of ${p.name} in stock`);run('UPDATE products SET stock=ROUND(stock-?,2) WHERE id=?',qty,id);return p};
const balance=id=>get("SELECT ROUND(COALESCE(SUM(CASE type WHEN 'purchase' THEN amount ELSE -amount END),0),2) b FROM ledger WHERE user_id=?",id).b;
const ledger=id=>all('SELECT l.*,p.name product FROM ledger l LEFT JOIN products p ON p.id=l.product_id WHERE l.user_id=? ORDER BY date DESC,l.id DESC',id);
const tries=new Map();
const open={
  boot:(_,u)=>({settings:Object.fromEntries(all('SELECT * FROM settings').map(r=>[r.key,r.value])),products:all('SELECT * FROM products WHERE active=1'),user:u&&{name:u.name,role:u.role,address:u.address,khata_ok:u.khata_ok}}),
  register(b){need(b.name?.trim(),'Enter your name');need(/^9\d{9}$/.test(b.phone),'Enter a 10-digit mobile number');need(b.password?.length>=8,'Password needs 8 or more characters');need(!get('SELECT 1 FROM users WHERE phone=?',b.phone),'This number is already registered');
    return {login:run('INSERT INTO users(name,phone,address,pass) VALUES(?,?,?,?)',b.name.trim(),b.phone,b.address||'',hash(b.password)).lastInsertRowid}},
  login(b){const k=String(b.phone),t=tries.get(k)||{n:0,at:0};need(t.n<5||Date.now()-t.at>9e5,'Too many attempts. Wait 15 minutes.');
    const u=get('SELECT * FROM users WHERE phone=?',k);if(!u||!verify(String(b.password),u.pass)){tries.set(k,{n:t.n+1,at:Date.now()});throw new Error('Wrong number or password')}tries.delete(k);return {login:u.id}}
};
const member={
  order:(b,u)=>tx(()=>{need(b.items?.length,'Your cart is empty');need(b.address?.trim(),'Enter a delivery address');need(b.payment==='cod'||(b.payment==='khata'&&u.khata_ok),'Khata is not enabled for your account');
    let total=0;const items=b.items.map(i=>{const q=num(i.qty,'Invalid quantity'),p=take(i.id,q);total+=q*p.price;return {id:p.id,name:p.name,unit:p.unit,qty:q,price:p.price}});total=Math.round(total*100)/100;
    const id=run('INSERT INTO orders(user_id,date,total,payment,address,items) VALUES(?,?,?,?,?,?)',u.id,today(),total,b.payment,b.address,JSON.stringify(items)).lastInsertRowid;
    if(b.payment==='khata')run("INSERT INTO ledger(user_id,date,type,amount,note,order_id) VALUES(?,?,'purchase',?,?,?)",u.id,today(),total,'Online order #'+id,id);return {id}}),
  account:(_,u)=>({orders:all('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC',u.id),ledger:ledger(u.id),balance:balance(u.id)})
};
const admin={
  dashboard:()=>({orders:all('SELECT o.*,u.name customer,u.phone FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.id DESC LIMIT 200'),
    customers:all("SELECT id,name,phone,address,khata_ok FROM users WHERE role='customer' ORDER BY name").map(c=>({...c,balance:balance(c.id)})),
    months:all(`SELECT m,SUM(s) sales,SUM(r) received FROM (SELECT substr(date,1,7) m,total s,0 r FROM orders WHERE status!='Cancelled' AND payment='cod'
      UNION ALL SELECT substr(date,1,7),CASE type WHEN 'purchase' THEN amount ELSE 0 END,CASE type WHEN 'payment' THEN amount ELSE 0 END FROM ledger) GROUP BY m ORDER BY m DESC LIMIT 12`)}),
  khata:b=>({ledger:ledger(b.id),balance:balance(b.id)}),
  saveProduct(b){need(b.name?.trim()&&b.unit?.trim(),'Enter name and unit');const s=Number(b.stock);need(s>=0,'Invalid stock');const v=[b.name,b.unit,num(b.price,'Invalid price'),s,b.image||'',b.active?1:0];
    b.id?run('UPDATE products SET name=?,unit=?,price=?,stock=?,image=?,active=? WHERE id=?',...v,b.id):run('INSERT INTO products(name,unit,price,stock,image,active) VALUES(?,?,?,?,?,?)',...v)},
  entry:b=>tx(()=>{need(get("SELECT 1 FROM users WHERE id=? AND role='customer'",b.user_id),'Choose a customer');
    if(b.type==='payment')run("INSERT INTO ledger(user_id,date,type,amount,note) VALUES(?,?,'payment',?,?)",b.user_id,b.date||today(),num(b.amount,'Enter the amount'),b.note||'');
    else{const q=num(b.qty,'Enter the quantity'),p=take(b.product_id,q);run("INSERT INTO ledger(user_id,date,type,product_id,qty,amount,note) VALUES(?,?,'purchase',?,?,?,?)",b.user_id,b.date||today(),p.id,q,Math.round(q*p.price*100)/100,b.note||'')}}),
  removeEntry:b=>tx(()=>{const e=get('SELECT * FROM ledger WHERE id=?',b.id);need(e&&!e.order_id,'Cancel the order instead');if(e.product_id)run('UPDATE products SET stock=stock+? WHERE id=?',e.qty,e.product_id);run('DELETE FROM ledger WHERE id=?',e.id)}),
  status:b=>tx(()=>{const o=get('SELECT * FROM orders WHERE id=?',b.id);need(o&&o.status!=='Cancelled','This order cannot change');need(['Pending','Delivered','Cancelled'].includes(b.status),'Invalid status');
    if(b.status==='Cancelled'){for(const i of JSON.parse(o.items))run('UPDATE products SET stock=stock+? WHERE id=?',i.qty,i.id);run('DELETE FROM ledger WHERE order_id=?',o.id)}run('UPDATE orders SET status=? WHERE id=?',b.status,o.id)}),
  allowKhata:b=>{run('UPDATE users SET khata_ok=? WHERE id=?',b.ok?1:0,b.id)},
  saveSettings:b=>{for(const k of ['name','tagline','address','phone','about','logo'])run('UPDATE settings SET value=? WHERE key=?',String(b[k]??''),k)},
  allProducts:()=>({products:all('SELECT * FROM products')})
};
http.createServer((req,res)=>{
  const send=(code,data,h={})=>{res.writeHead(code,{'Content-Type':'application/json','X-Content-Type-Options':'nosniff',...h});res.end(JSON.stringify(data))};
  if(req.method==='GET'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Frame-Options':'DENY'});return res.end(fs.readFileSync(__dirname+'/public/index.html'))}
  if(req.method!=='POST'||req.headers['content-type']!=='application/json')return send(400,{error:'Bad request'});
  let raw='';req.on('data',d=>{raw+=d;if(raw.length>1e5)req.destroy()});
  req.on('end',()=>{try{
    const act=req.url.replace('/api/',''),b=JSON.parse(raw||'{}'),token=/sid=([a-f0-9]+)/.exec(req.headers.cookie||'')?.[1];
    const u=token&&get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE token=? AND expires>?',token,Date.now());
    const cookie=(v,age)=>({'Set-Cookie':`sid=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${process.env.HTTPS?'; Secure':''}`});
    if(act==='logout'){run('DELETE FROM sessions WHERE token=?',token||'');return send(200,{},cookie('',0))}
    const has=o=>Object.hasOwn(o,act),set=has(open)?open:has(member)?member:has(admin)?admin:null;
    if(!set)return send(404,{error:'Not found'});
    if(set!==open&&!u)return send(401,{error:'Please log in first'});
    if(set===admin&&u.role!=='admin')return send(403,{error:'Owner only'});
    const out=set[act](b,u)||{};
    if(out.login){const t=crypto.randomBytes(32).toString('hex');run('INSERT INTO sessions VALUES(?,?,?)',t,out.login,Date.now()+6048e5);return send(200,{},cookie(t,604800))}
    send(200,out);
  }catch(e){send(400,{error:e.message})}});
}).listen(process.env.PORT||3000,()=>console.log('Open http://localhost:'+(process.env.PORT||3000)));
