import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";

const PORT = Number(process.env.PORT || 10000);
const root = process.cwd();
const queue = [];
const cpuTimers = new Map();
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
const VALID_SKINS = new Set(["default","neon-pulse","solar-flare","void-circuit","crimson-nova"]);
const VALID_MAPS = new Set(["rift-city","aether-temple","ember-foundry","verdant-wilds"]);

const mime = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8", ".b64":"text/plain; charset=utf-8", ".glb":"model/gltf-binary" };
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

function send(ws, data) {
  if (!ws || ws.isBot || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(data));
}
function searchingCount() {
  return queue.filter(p => p.readyState === WebSocket.OPEN).length;
}
function broadcastStats() {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      send(client, { type:"lobby-stats", online:wss.clients.size, searching:searchingCount(), battles:matches.size });
    }
  }
}
function cleanName(value) { return String(value || "PLAYER").replace(/[^a-z0-9 _-]/gi,"").trim().slice(0,14) || "PLAYER"; }
function cleanHero(value) { return Object.hasOwn(HEROES,value) ? value : "solaris"; }
function cleanSkin(value) { return VALID_SKINS.has(value) ? value : "default"; }
function cleanMap(value) { return VALID_MAPS.has(value) ? value : "rift-city"; }
function number(value, fallback=0) { const n=Number(value); return Number.isFinite(n) ? Math.max(-25,Math.min(25,n)) : fallback; }
function removeFromQueue(ws) {
  const i=queue.indexOf(ws);
  if (i>=0) queue.splice(i,1);
}
function clearCpuTimer(ws) {
  const timer=cpuTimers.get(ws);
  if (timer) clearTimeout(timer);
  cpuTimers.delete(ws);
}
function publicPlayer(player) {
  return { id:player.id, name:player.name, hero:player.hero, skin:player.skin || "default", map:cleanMap(player.map), x:player.x, y:player.y, z:player.z, yaw:player.yaw, hp:player.hp };
}
function lobbyStatus(ws, message="Searching for a challenger...") {
  send(ws,{type:"queue-status",message,searching:searchingCount(),online:wss.clients.size});
}
function finishMatch(match, winnerId, reason="knockout") {
  if (!match || match.finished) return;
  match.finished=true;
  for (const [client,player] of match.players) {
    send(client,{type:"match-end",won:player.id===winnerId,reason});
    if (!client.isBot) client.matchId=null;
  }
  matches.delete(match.id);
  broadcastStats();
}
function disconnect(ws) {
  clearCpuTimer(ws);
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
    clearCpuTimer(a); clearCpuTimer(b);
    const pa=a.player, pb=b.player;
    const id="rift-"+Math.random().toString(36).slice(2,10);
    const match={id,finished:false,players:new Map()};
    Object.assign(pa,{x:-6,y:0,z:0,yaw:Math.PI/2,hp:100,ready:true,lastShot:0,lastUltimate:0});
    Object.assign(pb,{x:6,y:0,z:0,yaw:-Math.PI/2,hp:100,ready:true,lastShot:0,lastUltimate:0});
    match.players.set(a,pa); match.players.set(b,pb);
    matches.set(id,match); a.matchId=id; b.matchId=id;
    const arenaMap=cleanMap(pa.map);
    send(a,{type:"match-start",matchId:id,map:arenaMap,you:publicPlayer(pa),opponent:publicPlayer(pb)});
    send(b,{type:"match-start",matchId:id,map:arenaMap,you:publicPlayer(pb),opponent:publicPlayer(pa)});
  }
  for (const ws of queue) lobbyStatus(ws,"Portal open — matching you with another player or a CPU rival...");
  broadcastStats();
}
function startCpuMatch(ws) {
  clearCpuTimer(ws);
  if (!ws || ws.readyState!==WebSocket.OPEN || ws.matchId) return;
  removeFromQueue(ws);
  const me=ws.player;
  const botSocket={isBot:true,readyState:WebSocket.OPEN};
  const heroKeys=Object.keys(HEROES);
  let botHero=heroKeys[Math.floor(Math.random()*heroKeys.length)];
  if (botHero===me.hero) botHero=heroKeys[(heroKeys.indexOf(botHero)+3)%heroKeys.length];
  const bot={
    id:"cpu-"+Math.random().toString(36).slice(2,9),name:"RIFT BOT",hero:botHero,skin:"default",
    x:6,y:0,z:-5,yaw:-Math.PI/2,hp:100,lastShot:Date.now()+550,lastUltimate:Date.now()+12000,
    isBot:true,vy:0,lastThink:0,lastBroadcast:0,nextJump:Date.now()+4500
  };
  Object.assign(me,{x:-6,y:0,z:0,yaw:Math.PI/2,hp:100,ready:true,lastShot:0,lastUltimate:0});
  const id="cpu-"+Math.random().toString(36).slice(2,10);
  const match={id,finished:false,isCpu:true,players:new Map([[ws,me],[botSocket,bot]])};
  matches.set(id,match); ws.matchId=id;
  send(ws,{type:"queue-status",message:"CPU rival located — arena ready.",searching:0,online:wss.clients.size});
  send(ws,{type:"match-start",matchId:id,map:cleanMap(me.map),you:publicPlayer(me),opponent:{...publicPlayer(bot),isCpu:true}});
  broadcastStats();
}
function checkHit(shooter,target,dx,dz) {
  const vx=target.x-shooter.x, vz=target.z-shooter.z;
  const along=vx*dx+vz*dz;
  const side=Math.abs(vx*dz-vz*dx);
  return along>0.5 && along<17 && side<1.05 && Math.abs((target.y||0)-(shooter.y||0))<1.35;
}
function cpuTick() {
  const now=Date.now(), dt=.05;
  for (const match of matches.values()) {
    if (!match.isCpu || match.finished) continue;
    const entries=[...match.players.entries()];
    const humanEntry=entries.find(([client])=>!client.isBot);
    const botEntry=entries.find(([client])=>client.isBot);
    if (!humanEntry || !botEntry) continue;
    const [humanWs,human]=humanEntry;
    const [botWs,bot]=botEntry;
    if (humanWs.readyState!==WebSocket.OPEN) continue;

    let dx=human.x-bot.x, dz=human.z-bot.z;
    let distance=Math.hypot(dx,dz)||1, nx=dx/distance, nz=dz/distance;
    if (now-bot.lastThink>=50) {
      bot.lastThink=now;
      const closing=distance>8?1:(distance<4?-.48:0);
      const strafe=Math.sin(now/1050)*.52;
      bot.x=Math.max(-19,Math.min(19,bot.x+(nx*closing-nz*strafe)*4.0*dt));
      bot.z=Math.max(-19,Math.min(19,bot.z+(nz*closing+nx*strafe)*4.0*dt));
      bot.yaw=Math.atan2(human.x-bot.x,human.z-bot.z);
      if (now>bot.nextJump && bot.y<=0.001) { bot.vy=6.8; bot.nextJump=now+5200+Math.random()*1800; }
      bot.vy-=19.5*dt; bot.y=Math.max(0,bot.y+bot.vy*dt);
      if (bot.y===0) bot.vy=0;
    }
    if (now-bot.lastBroadcast>110) {
      bot.lastBroadcast=now;
      send(humanWs,{type:"opponent-state",player:{id:bot.id,x:bot.x,y:bot.y,z:bot.z,yaw:bot.yaw,hp:bot.hp}});
    }

    dx=human.x-bot.x; dz=human.z-bot.z;
    distance=Math.hypot(dx,dz)||1;
    if (now-bot.lastShot>1050 && distance<17) {
      bot.lastShot=now;
      const angle=Math.atan2(dx,dz)+(Math.random()-.5)*.11;
      const shotX=Math.sin(angle), shotZ=Math.cos(angle);
      send(humanWs,{type:"projectile",x:bot.x,y:bot.y,z:bot.z,dx:shotX,dz:shotZ,hero:bot.hero});
      if (checkHit(bot,human,shotX,shotZ)) {
        human.hp=Math.max(0,human.hp-7);
        send(humanWs,{type:"hit-effect",x:human.x,z:human.z,hero:bot.hero});
        send(humanWs,{type:"health",mine:human.hp,opponent:bot.hp});
        if (human.hp<=0) { finishMatch(match,bot.id); continue; }
      }
    }
    if (now-bot.lastUltimate>15000 && distance<7.4) {
      bot.lastUltimate=now;
      const radius=HEROES[bot.hero].radius;
      send(humanWs,{type:"ultimate-effect",x:bot.x,z:bot.z,hero:bot.hero,radius});
      if (Math.hypot(human.x-bot.x,human.y-bot.y,human.z-bot.z)<=radius) {
        human.hp=Math.max(0,human.hp-17);
        send(humanWs,{type:"health",mine:human.hp,opponent:bot.hp});
        if (human.hp<=0) { finishMatch(match,bot.id); continue; }
      }
    }
  }
}

wss.on("connection", ws => {
  ws.id=Math.random().toString(36).slice(2,9)+Date.now().toString(36).slice(-4);
  ws.player={id:ws.id,name:"PLAYER",hero:"solaris",skin:"default",map:"rift-city",x:0,y:0,z:0,yaw:0,hp:100,lastShot:0,lastUltimate:0};
  send(ws,{type:"connected"});
  broadcastStats();

  ws.on("message", raw => {
    let msg; try { msg=JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type!=="string") return;

    if (msg.type==="profile") {
      ws.player.name=cleanName(msg.name);
      ws.player.hero=cleanHero(msg.hero);
      ws.player.skin=cleanSkin(msg.skin);
      ws.player.map=cleanMap(msg.map);
      if (!ws.matchId) send(ws,{type:"profile-ok"});
      return;
    }
    if (msg.type==="queue-join") {
      if (ws.matchId) return;
      clearCpuTimer(ws);
      removeFromQueue(ws);
      ws.player.name=cleanName(msg.name || ws.player.name);
      ws.player.hero=cleanHero(msg.hero || ws.player.hero);
      ws.player.skin=cleanSkin(msg.skin || ws.player.skin);
      ws.player.map=cleanMap(msg.map || ws.player.map);
      queue.push(ws);
      lobbyStatus(ws,"Portal entered — finding a player or preparing a CPU rival...");
      cpuTimers.set(ws,setTimeout(()=>startCpuMatch(ws),2300));
      pairPlayers();
      return;
    }
    if (msg.type==="queue-leave") {
      clearCpuTimer(ws);
      removeFromQueue(ws);
      lobbyStatus(ws,"You left matchmaking.");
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

setInterval(cpuTick,50);
server.listen(PORT,"0.0.0.0",()=>console.log("Power Clash lobby server listening on "+PORT));
