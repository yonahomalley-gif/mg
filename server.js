import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.PORT || 10000);
const rooms = new Map();
const root = process.cwd();
const mime = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8" };

const server = http.createServer((req,res) => {
  const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  const requested = pathname === "/" ? "/index.html" : pathname;
  const file = path.resolve(root, "." + requested);
  if (!file.startsWith(root + path.sep)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(file, (err,data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server });

function send(ws,data) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
function roomOf(ws) { return ws.code ? rooms.get(ws.code) : null; }
function others(room, ws, data) { for (const client of room.keys()) if (client !== ws) send(client,data); }
function safeName(v) { return String(v || "PLAYER").replace(/[^a-z0-9 _-]/gi,"").trim().slice(0,14) || "PLAYER"; }
function safeHero(v) { return ["solaris","bulwark","voltstrike"].includes(v) ? v : "solaris"; }
function num(v, fallback=0) { const n=Number(v); return Number.isFinite(n) ? Math.max(-30,Math.min(30,n)) : fallback; }
function code() { const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let c; do { c=Array.from({length:6},()=>chars[Math.floor(Math.random()*chars.length)]).join(""); } while(rooms.has(c)); return c; }
function publicPlayers(room) { return [...room.values()].map(p=>({id:p.id,name:p.name,hero:p.hero})); }
function leave(ws) {
  const c=ws.code; ws.code=null;
  if (!c) return;
  const room=rooms.get(c); if (!room) return;
  room.delete(ws);
  for (const client of room.keys()) send(client,{type:"peer-left"});
  if (!room.size) rooms.delete(c);
}
function playerPair(room,ws) {
  const me=room.get(ws); const other=[...room.entries()].find(([client])=>client!==ws);
  return {me, other:other?.[1], otherWs:other?.[0]};
}
function dist(a,b) { return Math.hypot(a.x-b.x,a.z-b.z); }

wss.on("connection", ws => {
  ws.id=Math.random().toString(36).slice(2,9)+Date.now().toString(36).slice(-4);
  ws.on("message", raw => {
    let m; try { m=JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m.type!=="string") return;
    if (m.type==="create") {
      leave(ws);
      const c=code(), p={id:ws.id,name:safeName(m.name),hero:safeHero(m.hero),ready:false,x:-6,z:0,yaw:0,hp:100};
      const room=new Map([[ws,p]]); rooms.set(c,room); ws.code=c;
      send(ws,{type:"room",code:c,id:ws.id,players:[]}); return;
    }
    if (m.type==="join") {
      leave(ws);
      const c=String(m.code||"").toUpperCase().trim(), room=rooms.get(c);
      if (!room) return send(ws,{type:"error",message:"Room not found. Check the code and try again."});
      if (room.size>=2) return send(ws,{type:"error",message:"That room is full."});
      const p={id:ws.id,name:safeName(m.name),hero:safeHero(m.hero),ready:false,x:6,z:0,yaw:Math.PI,hp:100};
      room.set(ws,p); ws.code=c;
      const peer=publicPlayers(room).find(x=>x.id!==ws.id);
      send(ws,{type:"room",code:c,id:ws.id,players:peer?[peer]:[]});
      others(room,ws,{type:"peer-joined",player:{id:p.id,name:p.name,hero:p.hero}}); return;
    }
    const room=roomOf(ws); if (!room) return;
    const {me,other,otherWs}=playerPair(room,ws); if (!me) return;
    if (m.type==="ready") {
      me.ready=true;
      if (otherWs) send(otherWs,{type:"peer-ready"});
      if (room.size===2 && [...room.values()].every(p=>p.ready)) {
        for (const client of room.keys()) send(client,{type:"start",players:publicPlayers(room)});
      }
      return;
    }
    if (m.type==="state") {
      me.x=num(m.x,me.x); me.z=num(m.z,me.z); me.yaw=num(m.yaw,me.yaw);
      others(room,ws,{type:"state",player:{id:me.id,x:me.x,z:me.z,yaw:me.yaw,hp:me.hp}});
      return;
    }
    if (m.type==="shoot") {
      const x=num(m.x,me.x), z=num(m.z,me.z), dx=num(m.dx), dz=num(m.dz);
      others(room,ws,{type:"bolt",x,z,dx,dz,hero:me.hero});
      if (other) {
        const vx=other.x-x, vz=other.z-z, t=vx*dx+vz*dz, side=Math.abs(vx*dz-vz*dx);
        if (t>0.5 && t<16 && side<1.0) {
          const damage=me.hero==="bulwark"?18:me.hero==="voltstrike"?8:12;
          other.hp=Math.max(0,other.hp-damage);
          send(otherWs,{type:"health",mine:other.hp,opponent:me.hp});
          send(ws,{type:"health",mine:me.hp,opponent:other.hp});
          if (other.hp===0) {
            send(ws,{type:"result",won:true});
            send(otherWs,{type:"result",won:false});
            me.ready=false; other.ready=false;
          }
        }
      }
      return;
    }
    if (m.type==="ultimate") {
      if (other && dist(me,other)<(me.hero==="bulwark"?8:6.5)) {
        const damage=me.hero==="bulwark"?32:me.hero==="voltstrike"?23:26;
        other.hp=Math.max(0,other.hp-damage);
        send(otherWs,{type:"health",mine:other.hp,opponent:me.hp});
        send(ws,{type:"health",mine:me.hp,opponent:other.hp});
        if (other.hp===0) {
          send(ws,{type:"result",won:true});
          send(otherWs,{type:"result",won:false});
          me.ready=false; other.ready=false;
        }
      }
      const payload={type:"pulse",x:me.x,z:me.z,hero:me.hero};
      for (const client of room.keys()) send(client,payload);
      return;
    }
    if (m.type==="ping") { send(ws,{type:"pong",at:m.at}); return; }
  });
  ws.on("close",()=>leave(ws));
  ws.on("error",()=>leave(ws));
});
server.listen(PORT,"0.0.0.0",()=>console.log("Power Clash 3D listening on "+PORT));
