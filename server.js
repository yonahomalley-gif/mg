import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.PORT || 10000);
const root = process.cwd();
const queue = [];
const matches = new Map();
const HEROES = {
  solaris:    { damage: 12, rate: 270, ultimate: 27, radius: 6.5 },
  bulwark:    { damage: 18, rate: 470, ultimate: 34, radius: 8.0 },
  voltstrike: { damage: 8,  rate: 155, ultimate: 23, radius: 6.0 },
  frostbyte:  { damage: 11, rate: 340, ultimate: 28, radius: 7.0 },
  riftwalker: { damage: 10, rate: 310, ultimate: 30, radius: 7.5 },
  tidecaller: { damage: 10, rate: 240, ultimate: 26, radius: 7.0 },
  verdant:    { damage: 13, rate: 380, ultimate: 29, radius: 7.5 },
  shadowflare:{ damage: 9,  rate: 220, ultimate: 31, radius: 6.5 }
};

const mime = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8" };
const server = http.createServer((req,res) => {
  const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  const file = path.resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(file, (err,data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream", "Cache-Control":"no-store" });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function send(ws, data) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
function broadcastStats() {
  for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) {
    send(client, { type:"lobby-stats", online:wss.clients.size, searching:queue.filter(p=>p.readyState===WebSocket.OPEN).length, battles:matches.size });
  }
}
function cleanName(value) { return String(value || "PLAYER").replace(/[^a-z0-9 _-]/gi,"").trim().slice(0,14) || "PLAYER"; }
function cleanHero(value) { return Object.hasOwn(HEROES,value) ? value : "solaris"; }
function number(value, fallback=0) { const n=Number(value); return Number.isFinite(n) ? Math.max(-25,Math.min(25,n)) : fallback; }
function removeFromQueue(ws) {
  const i=queue.indexOf(ws);
  if (i>=0) queue.splice(i,1);
}
function publicPlayer(player) {
  return { id:player.id, name:player.name, hero:player.hero, x:player.x, y:player.y, z:player.z, yaw:player.yaw, hp:player.hp };
}
function lobbyStatus(ws, message="Searching for a challenger...") {
  send(ws,{type:"queue-status",message,searching:queue.length,online:wss.clients.size});
}
function finishMatch(match, winnerId, reason="knockout") {
  if (!match || match.finished) return;
  match.finished=true;
  for (const [client,player] of match.players) {
    send(client,{type:"match-end",won:player.id===winnerId,reason});
    client.matchId=null;
  }
  matches.delete(match.id);
  broadcastStats();
}
function disconnect(ws) {
  removeFromQueue(ws);
  const match=ws.matchId ? matches.get(ws.matchId) : null;
  if (match && !match.finished) {
    const other=[...match.players.entries()].find(([client])=>client!==ws);
    if (other) finishMatch(match,other[1].id,"opponent-left");
    else matches.delete(match.id);
  }
  ws.matchId=null;
  broadcastStats();
}
function pairPlayers() {
  while (queue.length>=2) {
    const a=queue.shift(), b=queue.shift();
    if (!a || !b || a.readyState!==WebSocket.OPEN || b.readyState!==WebSocket.OPEN) continue;
    if (a.matchId || b.matchId) continue;
    const pa=a.player, pb=b.player;
    const id="rift-"+Math.random().toString(36).slice(2,10);
    const match={id,finished:false,players:new Map()};
    Object.assign(pa,{x:-6,y:0,z:0,yaw:Math.PI/2,hp:100,ready:true,lastShot:0,lastUltimate:0});
    Object.assign(pb,{x:6,y:0,z:0,yaw:-Math.PI/2,hp:100,ready:true,lastShot:0,lastUltimate:0});
    match.players.set(a,pa); match.players.set(b,pb);
    matches.set(id,match); a.matchId=id; b.matchId=id;
    send(a,{type:"match-start",matchId:id,you:publicPlayer(pa),opponent:publicPlayer(pb)});
    send(b,{type:"match-start",matchId:id,you:publicPlayer(pb),opponent:publicPlayer(pa)});
  }
  for (const ws of queue) lobbyStatus(ws,"Portal is open — waiting for another hero...");
  broadcastStats();
}
function checkHit(shooter,target,dx,dz) {
  const vx=target.x-shooter.x, vz=target.z-shooter.z;
  const along=vx*dx+vz*dz;
  const side=Math.abs(vx*dz-vz*dx);
  return along>0.5 && along<17 && side<1.05 && Math.abs((target.y||0)-(shooter.y||0))<1.35;
}

wss.on("connection", ws => {
  ws.id=Math.random().toString(36).slice(2,9)+Date.now().toString(36).slice(-4);
  ws.player={id:ws.id,name:"PLAYER",hero:"solaris",x:0,z:0,yaw:0,hp:100,lastShot:0,lastUltimate:0};
  send(ws,{type:"connected"});
  broadcastStats();

  ws.on("message", raw => {
    let msg; try { msg=JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type!=="string") return;

    if (msg.type==="profile") {
      ws.player.name=cleanName(msg.name);
      ws.player.hero=cleanHero(msg.hero);
      if (!ws.matchId) send(ws,{type:"profile-ok"});
      return;
    }
    if (msg.type==="queue-join") {
      if (ws.matchId) return;
      removeFromQueue(ws);
      ws.player.name=cleanName(msg.name || ws.player.name);
      ws.player.hero=cleanHero(msg.hero || ws.player.hero);
      if (!queue.includes(ws)) queue.push(ws);
      lobbyStatus(ws,"Portal entered — finding an opponent...");
      pairPlayers();
      return;
    }
    if (msg.type==="queue-leave") {
      removeFromQueue(ws);
      lobbyStatus(ws,"You left the portal queue.");
      broadcastStats();
      return;
    }
    if (msg.type==="ping") { send(ws,{type:"pong",at:msg.at}); return; }

    const match=ws.matchId ? matches.get(ws.matchId) : null;
    if (!match || match.finished) return;
    const me=match.players.get(ws);
    const otherEntry=[...match.players.entries()].find(([client])=>client!==ws);
    if (!me || !otherEntry) return;
    const [otherWs,other]=otherEntry;

    if (msg.type==="state") {
      me.x=number(msg.x,me.x); me.y=number(msg.y,me.y); me.z=number(msg.z,me.z); me.yaw=number(msg.yaw,me.yaw);
      send(otherWs,{type:"opponent-state",player:{id:me.id,x:me.x,y:me.y,z:me.z,yaw:me.yaw,hp:me.hp}});
      return;
    }
    if (msg.type==="shoot") {
      const def=HEROES[me.hero], now=Date.now();
      if (now-me.lastShot<def.rate) return;
      me.lastShot=now;
      let dx=number(msg.dx), dz=number(msg.dz), len=Math.hypot(dx,dz)||1;
      dx/=len; dz/=len;
      send(otherWs,{type:"projectile",x:me.x,y:me.y,z:me.z,dx,dz,hero:me.hero});
      if (checkHit(me,other,dx,dz)) {
        other.hp=Math.max(0,other.hp-def.damage);
        send(ws,{type:"health",mine:me.hp,opponent:other.hp});
        send(otherWs,{type:"health",mine:other.hp,opponent:me.hp});
        send(ws,{type:"hit-effect",x:other.x,z:other.z,hero:me.hero});
        send(otherWs,{type:"hit-effect",x:other.x,z:other.z,hero:me.hero});
        if (other.hp<=0) finishMatch(match,me.id);
      }
      return;
    }
    if (msg.type==="ultimate") {
      const def=HEROES[me.hero], now=Date.now();
      if (now-me.lastUltimate<9000) return;
      me.lastUltimate=now;
      const radius=def.radius;
      send(otherWs,{type:"ultimate-effect",x:me.x,z:me.z,hero:me.hero,radius});
      if (Math.hypot(other.x-me.x,other.y-me.y,other.z-me.z)<=radius) {
        other.hp=Math.max(0,other.hp-def.ultimate);
        send(ws,{type:"health",mine:me.hp,opponent:other.hp});
        send(otherWs,{type:"health",mine:other.hp,opponent:me.hp});
        if (other.hp<=0) finishMatch(match,me.id);
      }
    }
  });
  ws.on("close",()=>disconnect(ws));
  ws.on("error",()=>disconnect(ws));
});

server.listen(PORT,"0.0.0.0",()=>console.log("Power Clash portal server listening on "+PORT));
