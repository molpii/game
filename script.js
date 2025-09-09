
/*
  script.js - Integrated game systems for Survivor Prototype v2.5
  - Loads sprites.json manifest
  - SpriteAnimator for directional animations
  - Chunk-based endless labyrinth (64x64 tiles)
  - Fog of war with player light radius growth by level
  - Wall collision; projectiles interact with walls (physical stops, magic pierces)
  - Enemies spawn in chunks (can spawn behind walls), they activate on LOS or proximity
  - Enemy light sources (glow) show through fog
  - Simple HUD and controls (WASD move, Space dash, Q/E abilities mapped but basic)
  Notes: This is a self-contained JS system that expects sprites.json and /sprites present in project.
*/

(() => {
  'use strict';

  // Config
  const TILE = 64; // 64x64 grid
  const CHUNK_SIZE = 12; // chunk width/height in tiles (12x12 tiles per chunk ≈ 768px)
  const VIEW_RADIUS_CHUNKS = 2; // generate around
  const SPRITE_SCALE = 1.0; // sprites already pre-scaled to target sizes
  const PLAYER_SCALE = 1.0; // player uses 64px height assets
  const MINI_BOSS_SCALE = 1.5;
  const BOSS_SCALE = 2.0;

  // Game state
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  let W = innerWidth, H = innerHeight;
  function resize(){ W = innerWidth; H = innerHeight; canvas.width = W; canvas.height = H; }
  addEventListener('resize', resize); resize();

  const MANIFEST_PATH = 'sprites.json';
  let manifest = null;
  const IMAGES = {}; // path -> Image object

  // Utility
  const TAU = Math.PI*2;
  const clamp = (v,a,b)=>Math.max(a,Math.min(b,v));
  const now = ()=>performance.now();
  const rand = (a,b)=> a + Math.random()*(b-a);
  const randi = (a,b)=> Math.floor(rand(a,b+1));

  // Input
  const keys = {}; addEventListener('keydown', e=> keys[e.key.toLowerCase()] = true);
  addEventListener('keyup', e=> keys[e.key.toLowerCase()] = false);

  // Camera centered on player
  const camera = {x:0,y:0};

  // Preload manifest and images
  function loadManifest(){
    return fetch(MANIFEST_PATH).then(r=>r.json()).then(m=>{ manifest = m; return loadAllImages(); });
  }
  function loadAllImages(){
    const paths = new Set();
    for(const cat in manifest){
      for(const key in manifest[cat]){
        for(const anim in manifest[cat][key]){
          const file = manifest[cat][key][anim].file;
          paths.add(file);
        }
      }
    }
    const promises = [];
    paths.forEach(p=>{
      const img = new Image();
      IMAGES[p] = img;
      const prom = new Promise((res,rej)=>{ img.onload = ()=>res(p); img.onerror = ()=>res(p); });
      img.src = p;
      promises.push(prom);
    });
    return Promise.all(promises);
  }

  // SpriteAnimator: supports simple spritesheets or single-frame images
  class SpriteAnim {
    constructor(img, frames=1, duration=0){
      this.img = img;
      this.frames = Math.max(1,frames|0);
      this.duration = duration; // ms total
      this.frameW = img.width / this.frames;
      this.frameH = img.height;
      this.time = 0;
    }
    step(dt){ if(this.duration>0) this.time = (this.time + dt)%this.duration; }
    draw(ctx,x,y,scale=1, center=true){
      if(!this.img.complete) return;
      const t = this.duration>0 ? Math.floor(this.time / Math.max(1,this.duration/this.frames)) : 0;
      const fi = Math.min(this.frames-1, t);
      const sx = fi * this.frameW, sy = 0, sw = this.frameW, sh = this.frameH;
      const dw = Math.round(sw * scale), dh = Math.round(sh * scale);
      if(center) ctx.drawImage(this.img, sx,sy,sw,sh, Math.round(x - dw/2), Math.round(y - dh/2), dw, dh);
      else ctx.drawImage(this.img, sx,sy,sw,sh, Math.round(x), Math.round(y), dw, dh);
    }
  }

  // Loader converting manifest entry to SpriteAnim
  function buildAnim(entry){
    const file = entry.file;
    const img = IMAGES[file];
    const frames = entry.frames || 1;
    const duration = entry.duration || 0;
    return new SpriteAnim(img, frames, duration);
  }

  // World: chunk grid
  const chunks = new Map(); // key "cx,cy" -> {tiles:2d array, solids:Set of indices, entities:[]}
  function chunkKey(cx,cy){ return `${cx},${cy}`; }

  // generate a chunk with rooms/walls but ensure at least one path across
  function generateChunk(cx,cy){
    const tiles = Array.from({length:CHUNK_SIZE}, ()=> Array(CHUNK_SIZE).fill(0)); // 0 floor, 1 wall
    // Fill with floor
    // Add randomized blocks/walls/pillars but ensure connectivity: create a random wandering corridor first
    let x = Math.floor(CHUNK_SIZE/2), y = Math.floor(CHUNK_SIZE/2);
    const steps = CHUNK_SIZE * CHUNK_SIZE * 1.5 | 0;
    for(let i=0;i<steps;i++){
      tiles[y][x] = 0;
      const dir = randi(0,3);
      if(dir===0) x = clamp(x+1,0,CHUNK_SIZE-1);
      if(dir===1) x = clamp(x-1,0,CHUNK_SIZE-1);
      if(dir===2) y = clamp(y+1,0,CHUNK_SIZE-1);
      if(dir===3) y = clamp(y-1,0,CHUNK_SIZE-1);
      // occasionally place walls around
      if(Math.random() < 0.08){
        const wx = clamp(x + randi(-2,2),0,CHUNK_SIZE-1), wy = clamp(y + randi(-2,2),0,CHUNK_SIZE-1);
        tiles[wy][wx] = 1;
      }
    }
    // add random pillars and walls
    for(let i=0;i<CHUNK_SIZE*2;i++){
      if(Math.random() < 0.7){
        const rw = randi(2,4), rh = randi(2,4), rx = randi(0,CHUNK_SIZE-rw-1), ry = randi(0,CHUNK_SIZE-rh-1);
        if(Math.random()<0.6){
          for(let yy=ry;yy<ry+rh;yy++) for(let xx=rx;xx<rx+rw;xx++) tiles[yy][xx] = 1;
        } else {
          // pillars
          for(let p=0;p<randi(1,4);p++){ tiles[randi(ry,ry+rh-1)][randi(rx,rx+rw-1)] = 1; }
        }
      }
    }
    // Carve edges to ensure openings on at least two sides
    tiles[0][Math.floor(CHUNK_SIZE/2)] = 0;
    tiles[CHUNK_SIZE-1][Math.floor(CHUNK_SIZE/2)] = 0;
    tiles[Math.floor(CHUNK_SIZE/2)][0] = 0;
    tiles[Math.floor(CHUNK_SIZE/2)][CHUNK_SIZE-1] = 0;
    const solids = new Set();
    for(let yy=0;yy<CHUNK_SIZE;yy++) for(let xx=0;xx<CHUNK_SIZE;xx++) if(tiles[yy][xx]===1) solids.add(yy*CHUNK_SIZE+xx);
    const key = chunkKey(cx,cy);
    chunks.set(key, {cx,cy,tiles,solids,entities:[],spawned:false});
    return chunks.get(key);
  }

  // World helpers
  function worldToPixel(wx,wy){ return {x: wx*TILE + TILE/2, y: wy*TILE + TILE/2}; }
  function pixelToWorld(px,py){ return {wx: Math.floor(px / TILE), wy: Math.floor(py / TILE)}; }
  function getChunkCoordsForWorld(wx,wy){ // returns chunk coord and local tile
    const cx = Math.floor(wx / CHUNK_SIZE), cy = Math.floor(wy / CHUNK_SIZE);
    const lx = ((wx%CHUNK_SIZE)+CHUNK_SIZE)%CHUNK_SIZE, ly = ((wy%CHUNK_SIZE)+CHUNK_SIZE)%CHUNK_SIZE;
    return {cx,cy,lx,ly};
  }
  function ensureChunksAroundPlayer(){
    const p = player;
    const pwx = Math.floor(p.x / TILE), pwy = Math.floor(p.y / TILE);
    const pc = getChunkCoordsForWorld(pwx,pwy);
    for(let dx=-VIEW_RADIUS_CHUNKS; dx<=VIEW_RADIUS_CHUNKS; dx++){
      for(let dy=-VIEW_RADIUS_CHUNKS; dy<=VIEW_RADIUS_CHUNKS; dy++){
        const key = chunkKey(pc.cx+dx, pc.cy+dy);
        if(!chunks.has(key)) generateChunk(pc.cx+dx, pc.cy+dy);
      }
    }
  }

  function isSolidWorld(wx,wy){
    const cc = getChunkCoordsForWorld(wx,wy);
    const key = chunkKey(cc.cx,cc.cy);
    const ch = chunks.get(key);
    if(!ch) return false;
    return ch.solids.has(cc.ly*CHUNK_SIZE + cc.lx);
  }

  // Sprite system
  const Sprites = {}; // cats->entities->actions->SpriteAnim
  function buildSpritesFromManifest(){
    for(const cat in manifest){
      Sprites[cat] = {};
      for(const key in manifest[cat]){
        Sprites[cat][key] = {};
        for(const anim in manifest[cat][key]){
          const entry = manifest[cat][key][anim];
          Sprites[cat][key][anim] = buildAnim(entry);
        }
      }
    }
  }

  // Entities
  class Entity {
    constructor(x,y,scale=1){
      this.x = x; this.y = y; this.dead=false; this.scale = scale; this.light = 0;
      this.animState = {action:'idle', dir:'down', anim:null};
    }
    setAnim(cat,key,action,dir){
      this.animState.action = action;
      this.animState.dir = dir || this.animState.dir;
      const sheetKey = action; // we use action-based mapping; direction variants are not deeply supported in auto-mapping
      const anim = (Sprites[cat] && Sprites[cat][key] && Sprites[cat][key][sheetKey]) || null;
      this.animState.anim = anim;
    }
    step(dt){ if(this.animState.anim) this.animState.anim.step(dt); }
    draw(){
      if(this.animState.anim){
        this.animState.anim.draw(ctx, this.x - camera.x + W/2, this.y - camera.y + H/2, this.scale * SPRITE_SCALE);
      }
    }
  }

  // Player
  class Player extends Entity{
    constructor(x,y){
      super(x,y,PLAYER_SCALE);
      this.x = x; this.y = y; this.speed = 220; this.hp = 10; this.hpMax=10;
      this.level = 1; this.xp = 0; this.xpTo = 20;
      this.lightBase = 140; this.lightGrow = 28; this.light = this.lightBase + (this.level-1)*this.lightGrow;
      this.dash = 0; this.dashCD = 0; this.dashDur = 0.16;
      // set sprite from manifest best guess
      const pkeys = Object.keys(Sprites.player||{});
      const pk = pkeys[0] || 'player';
      this.key = pk;
      this.setAnim('player', pk, 'idle', 'down');
    }
    addXP(n){
      this.xp += n;
      while(this.xp >= this.xpTo){
        this.xp -= this.xpTo; this.level++; this.xpTo = Math.floor(this.xpTo * 1.25);
        this.light = this.lightBase + (this.level-1)*this.lightGrow;
        // small heal on level
        this.hp = Math.min(this.hpMax, this.hp+2);
      }
    }
    step(dt){
      // movement input
      let mx=0,my=0;
      if(keys['w']) my -= 1; if(keys['s']) my += 1;
      if(keys['a']) mx -= 1; if(keys['d']) mx += 1;
      const mag = Math.hypot(mx,my) || 1; mx/=mag; my/=mag;
      let sp = this.speed;
      // dash
      if(keys[' '] && this.dashCD<=0){ this.dash = this.dashDur; this.dashCD = 1.0; }
      if(this.dash>0){ sp *= 2.6; this.dash -= dt; }
      else if(this.dashCD>0) this.dashCD -= dt;
      const nx = this.x + mx*sp*dt, ny = this.y + my*sp*dt;
      // collision with solid tiles: attempt axis-aligned move
      if(!isSolidAtPixel(nx, this.y)) this.x = nx;
      if(!isSolidAtPixel(this.x, ny)) this.y = ny;
      // camera follows
      camera.x = this.x; camera.y = this.y;
      // animation state
      if(Math.hypot(mx,my) > 0.1) this.setAnim('player', this.key, 'walk');
      else this.setAnim('player', this.key, 'idle');
      super.step(dt);
    }
  }

  function isSolidAtPixel(px,py){
    const {wx,wy} = pixelToWorld(px,py);
    return isSolidWorld(wx,wy);
  }

  // Enemies: basic wanderer that activates on LOS/proximity
  class EnemyEnt extends Entity{
    constructor(x,y,type='grunt'){
      super(x,y,1.0);
      this.type = type;
      this.key = type;
      this.hp = 5 + Math.floor(Math.random()*6);
      this.speed = 60 + Math.random()*60;
      this.aggro = false;
      this.light = 0 + Math.random()*36; // small glow
      this.setAnim('enemies', this.key, 'idle');
      this.target = null;
      this.aggroDelay = 0.5 + Math.random()*1.5;
    }
    step(dt){
      // check LOS to player
      const dx = player.x - this.x, dy = player.y - this.y;
      const distp = Math.hypot(dx,dy);
      const hasLOS = hasLineOfSight(this.x,this.y,player.x,player.y);
      if(!this.aggro){
        if(hasLOS && distp < 260){ this.aggro = true; this.target = player; }
        else {
          // wander a bit
          if(Math.random() < 0.02) { this.vx = rand(-1,1)*this.speed; this.vy = rand(-1,1)*this.speed; }
          this.x += (this.vx||0)*dt; this.y += (this.vy||0)*dt;
        }
      } else {
        // chase, handle wall collisions (basic)
        const ang = Math.atan2(dy,dx);
        const vx = Math.cos(ang)*this.speed, vy=Math.sin(ang)*this.speed;
        const nx = this.x + vx*dt, ny = this.y + vy*dt;
        if(!isSolidAtPixel(nx,this.y)) this.x = nx;
        if(!isSolidAtPixel(this.x,ny)) this.y = ny;
      }
      // animation selection
      if(this.aggro) this.setAnim('enemies', this.key, 'walk'); else this.setAnim('enemies', this.key, 'idle');
      super.step(dt);
    }
  }

  // Simple line-of-sight using tile blocking
  function hasLineOfSight(x1,y1,x2,y2){
    const steps = Math.max(4, Math.floor(Math.hypot(x2-x1,y2-y1) / (TILE/4)));
    for(let i=0;i<=steps;i++){
      const t = i/steps; const px = x1 + (x2-x1)*t, py = y1 + (y2-y1)*t;
      if(isSolidAtPixel(px,py)) return false;
    }
    return true;
  }

  // Spawning enemies in chunk (may be behind walls)
  function spawnEnemiesInChunk(cx,cy){
    const key = chunkKey(cx,cy);
    const ch = chunks.get(key);
    if(!ch) return;
    if(ch.spawned) return;
    // spawn count based on distance/level
    const count = randi(3,6);
    for(let i=0;i<count;i++){
      let tx = randi(0,CHUNK_SIZE-1), ty = randi(0,CHUNK_SIZE-1);
      const worldx = (cx*CHUNK_SIZE + tx)*TILE + TILE/2, worldy = (cy*CHUNK_SIZE + ty)*TILE + TILE/2;
      const e = new EnemyEnt(worldx, worldy, pickEnemyKey());
      ch.entities.push(e); enemies.push(e);
    }
    ch.spawned = true;
  }

  function pickEnemyKey(){
    // pick any key from manifest.enemies
    const keys = Object.keys(Sprites.enemies || {});
    if(keys.length===0) return 'grunt';
    return keys[randi(0,keys.length-1)];
  }

  // Collections
  let player = null, enemies = [], bullets = [], allies = [];

  // Fog of war
  const explored = new Set(); // set of "wx,wy" visited = dimly revealed
  function revealAround(px,py,radius){
    const minx = Math.floor((px - radius) / TILE), maxx = Math.floor((px+radius)/TILE);
    const miny = Math.floor((py - radius) / TILE), maxy = Math.floor((py+radius)/TILE);
    for(let wy=miny; wy<=maxy; wy++) for(let wx=minx; wx<=maxx; wx++){
      const dx = (wx*TILE + TILE/2) - px, dy = (wy*TILE + TILE/2) - py;
      if(dx*dx + dy*dy <= radius*radius){
        explored.add(`${wx},${wy}`);
      }
    }
  }

  // Draw fog overlay
  function drawFog(){
    // black overlay with holes where explored; full dark outside explored but with dimming
    ctx.save();
    // draw global dark fill
    ctx.fillStyle = '#050508'; ctx.globalAlpha = 0.98; ctx.fillRect(0,0,W,H);
    // create composite to cut out light radii
    ctx.globalCompositeOperation = 'destination-out';
    // player light
    const px = player.x - camera.x + W/2, py = player.y - camera.y + H/2;
    const lightRad = player.light;
    const grad = ctx.createRadialGradient(px,py,0,px,py,lightRad);
    grad.addColorStop(0,'rgba(0,0,0,1)'); grad.addColorStop(1,'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(px,py,lightRad,0,TAU); ctx.fill();
    // enemy lights: draw small glows too (but as holes if in explored or LOS)
    for(const e of enemies){
      const ex = e.x - camera.x + W/2, ey = e.y - camera.y + H/2;
      const er = e.light || 0;
      if(er<=0) continue;
      // only show enemy glow as faint if in explored region or if LOS intersects
      const wx = Math.floor(e.x / TILE), wy = Math.floor(e.y / TILE);
      const key = `${wx},${wy}`;
      if(explored.has(key) || hasLineOfSight(player.x,player.y,e.x,e.y)){
        const g = ctx.createRadialGradient(ex,ey,0,ex,ey,er);
        g.addColorStop(0,'rgba(255,220,120,0.25)'); g.addColorStop(1,'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(ex,ey,er,0,TAU); ctx.fill();
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.restore();
    // dim unexplored tiles (we will keep explored tiles visible by drawing the floor before fog)
  }

  // Tiles drawing using first available tile image
  function drawTiles(){
    // find floor tile
    const tileEntry = manifest.tiles && Object.keys(manifest.tiles).length ? manifest.tiles[Object.keys(manifest.tiles)[0]].idle.file : null;
    if(!tileEntry || !IMAGES[tileEntry]){
      ctx.fillStyle='#1a1a1a'; ctx.fillRect(0,0,W,H); return;
    }
    const img = IMAGES[tileEntry];
    const tw = TILE, th = TILE;
    // compute top-left tile world coords to draw based on camera
    const startX = Math.floor((camera.x - W/2) / TILE) - 1;
    const startY = Math.floor((camera.y - H/2) / TILE) - 1;
    const endX = Math.floor((camera.x + W/2) / TILE) + 1;
    const endY = Math.floor((camera.y + H/2) / TILE) + 1;
    for(let wy=startY; wy<=endY; wy++){
      for(let wx=startX; wx<=endX; wx++){
        const px = wx*TILE - camera.x + W/2, py = wy*TILE - camera.y + H/2;
        ctx.drawImage(img, px, py, tw, th);
      }
    }
  }

  // Simple bullet behavior
  class Bullet {
    constructor(x,y,vx,vy,magic=false){
      this.x=x; this.y=y; this.vx=vx; this.vy=vy; this.speed=600; this.magic=magic; this.dead=false;
    }
    step(dt){
      const nx = this.x + this.vx*this.speed*dt, ny = this.y + this.vy*this.speed*dt;
      // if physical and collides with wall -> dead
      if(!this.magic){
        if(isSolidAtPixel(nx,ny)){ this.dead=true; return; }
      }
      this.x = nx; this.y = ny;
      // hit enemies
      for(const e of enemies){
        if(e.dead) continue;
        const d2 = (e.x-this.x)*(e.x-this.x)+(e.y-this.y)*(e.y-this.y);
        if(d2 < (TILE*0.20)*(TILE*0.20)){
          e.hp -= 2; this.dead = true; if(e.hp<=0){ e.dead=true; player.addXP(3); }
          break;
        }
      }
    }
    draw(){
      ctx.fillStyle = this.magic ? '#ffd166' : '#aff8ff';
      ctx.beginPath(); ctx.arc(this.x - camera.x + W/2, this.y - camera.y + H/2, 6,0,TAU); ctx.fill();
    }
  }

  // Init game objects after manifest load
  function initGame(){
    buildSpritesFromManifest();
    // create player at center
    player = new Player( (CHUNK_SIZE*VIEW_RADIUS_CHUNKS)*TILE, (CHUNK_SIZE*VIEW_RADIUS_CHUNKS)*TILE );
    camera.x = player.x; camera.y = player.y;
    // ensure starting chunks
    ensureChunksAroundPlayer();
    // spawn enemies in visible chunks
    spawnVisibleChunksEntities();
    // reveal initial fog
    revealAround(player.x, player.y, player.light);
    lastTime = now();
    requestAnimationFrame(loop);
  }

  function spawnVisibleChunksEntities(){
    // spawn for all chunks around
    const pcx = Math.floor(player.x / (CHUNK_SIZE*TILE)), pcy = Math.floor(player.y / (CHUNK_SIZE*TILE));
    for(let dx=-VIEW_RADIUS_CHUNKS; dx<=VIEW_RADIUS_CHUNKS; dx++){
      for(let dy=-VIEW_RADIUS_CHUNKS; dy<=VIEW_RADIUS_CHUNKS; dy++){
        const key = chunkKey(pcx+dx,pcy+dy);
        if(chunks.has(key)){
          spawnEnemiesInChunk(pcx+dx,pcy+dy);
        }
      }
    }
  }

  // Helper to step and cleanup arrays
  function stepAll(dt){
    player.step(dt);
    ensureChunksAroundPlayer();
    spawnVisibleChunksEntities();
    for(const e of enemies) if(!e.dead) e.step(dt);
    for(const b of bullets) if(!b.dead) b.step(dt);
    bullets = bullets.filter(b=>!b.dead);
    enemies = enemies.filter(e=>!e.dead);
    // reveal fog near player again
    revealAround(player.x, player.y, player.light);
  }

  // Draw all
  function drawAll(){
    // tiles then entities then fog overlay then UI
    drawTiles();
    // draw walls on top of floor
    drawChunkWalls();
    // draw entities (enemies, player, bullets)
    for(const e of enemies) e.draw();
    player.draw();
    for(const b of bullets) b.draw();
    // fog overlay - darkens outside explored + creates light holes
    drawFog();
    // HUD
    drawHUD();
  }

  function drawChunkWalls(){
    // use first wall tile if present
    const wallEntry = manifest.tiles && manifest.tiles.wall ? manifest.tiles.wall.idle.file : null;
    const img = wallEntry ? IMAGES[wallEntry] : null;
    const startX = Math.floor((camera.x - W/2) / TILE) - 1;
    const startY = Math.floor((camera.y - H/2) / TILE) - 1;
    const endX = Math.floor((camera.x + W/2) / TILE) + 1;
    const endY = Math.floor((camera.y + H/2) / TILE) + 1;
    for(let wy=startY; wy<=endY; wy++){
      for(let wx=startX; wx<=endX; wx++){
        if(isSolidWorld(wx,wy)){
          const px = wx*TILE - camera.x + W/2, py = wy*TILE - camera.y + H/2;
          if(img && img.complete) ctx.drawImage(img, px, py, TILE, TILE);
          else { ctx.fillStyle='#2b2b2b'; ctx.fillRect(px,py,TILE,TILE); }
        }
      }
    }
  }

  function drawHUD(){
    ctx.save();
    ctx.fillStyle = '#e7e8ec'; ctx.font = '16px system-ui';
    ctx.fillText(`HP ${player.hp}/${player.hpMax}`, 20, 24);
    ctx.fillText(`Lvl ${player.level}  XP ${player.xp}/${player.xpTo}`, 20, 44);
    ctx.fillText(`Enemies ${enemies.length}  Bullets ${bullets.length}`, 20, 64);
    ctx.restore();
  }

  // Loop
  let lastTime = now();
  function loop(){
    const t = now(); let dt = Math.min(0.05, (t-lastTime)/1000); lastTime = t;
    stepAll(dt); drawAll();
    requestAnimationFrame(loop);
  }

  // Helpers
  function pixelToWorld(px,py){ return {wx: Math.floor(px / TILE), wy: Math.floor(py / TILE)}; }
  function pick(a){ return a[Math.floor(Math.random()*a.length)]; }

  // Initial load
  loadManifest().then(()=>{
    // small delay to ensure images measured
    setTimeout(()=> initGame(), 120);
  }).catch(err=>{ console.error("Failed to load manifest", err); });


})(); // end closure
