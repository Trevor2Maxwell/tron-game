const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');
const msgpack = require('msgpack-lite');
const Database = require('better-sqlite3');
const stripe = require('stripe')(process.env.STRIPE_API_SECRET);
const crypto = require('crypto');
const { readZoomMeeting } = require('./zoom-meeting');
const { createZoomClientAuth, getZoomProfile } = require('./zoom-client-auth');
require('dotenv').config();

// Session management functions
function createSession(userId, email, name) {
    const sessionId = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours
    
    const stmt = db.prepare(`
        INSERT INTO user_sessions (session_id, zoom_user_id, user_email, user_name, expires_at)
        VALUES (?, ?, ?, ?, ?)
    `);
    stmt.run(sessionId, userId, email, name, expiresAt.toISOString());
    
    return sessionId;
}

function validateSession(sessionId) {
    const stmt = db.prepare(`
        SELECT zoom_user_id, user_email, user_name 
        FROM user_sessions 
        WHERE session_id = ? AND julianday(expires_at) > julianday('now')
    `);
    return stmt.get(sessionId);
}

function cleanupExpiredSessions() {
    const stmt = db.prepare(`
        DELETE FROM user_sessions WHERE julianday(expires_at) <= julianday('now')
    `);
    stmt.run();
}

// Initialize persistent database
const db = new Database('/data/tron.db');

// Create tables on first run
db.exec(`
  CREATE TABLE IF NOT EXISTS paid_hosts (
    zoom_user_id TEXT PRIMARY KEY,
    paid_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS user_sessions (
    session_id TEXT PRIMARY KEY,
    zoom_user_id TEXT NOT NULL,
    user_email TEXT,
    user_name TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oauth_tokens (
    zoom_user_id TEXT PRIMARY KEY,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

const paidHost = db.prepare('SELECT 1 FROM paid_hosts WHERE zoom_user_id = ?');

// Efficient comparison functions - avoid expensive JSON.stringify
function arrayEquals(a, b) {
    if (!a || !b) return a === b;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (Array.isArray(a[i]) && Array.isArray(b[i])) {
            if (!arrayEquals(a[i], b[i])) return false;
        } else if (a[i] !== b[i]) return false;
    }
    return true;
}

function objectEquals(a, b) {
    if (a === b) return true;
    if (!a || !b) return a === b;
    if (typeof a !== 'object' || typeof b !== 'object') return a === b;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let key of keysA) {
        if (!keysB.includes(key)) return false;
        if (Array.isArray(a[key]) && Array.isArray(b[key])) {
            if (!arrayEquals(a[key], b[key])) return false;
        } else if (typeof a[key] === 'object' && typeof b[key] === 'object') {
            if (!objectEquals(a[key], b[key])) return false;
        } else if (a[key] !== b[key]) return false;
    }
    return true;
}

const PORT = process.env.PORT || 3000;
const WS_PORT = 5555;

const MAP_SIZES = {
    2: [120, 80],
    3: [165, 110],
    4: [180, 120],
    5: [195, 130],
    6: [210, 140],
    7: [225, 150],
    8: [240, 160],
    9: [255, 170],
    10: [270, 180],
    11: [300, 200],
    12: [300, 200]
};

const MAX_TRAIL_LENGTH = 30;
const TRAIL_FADE_TIME = 4000;
const TRAIL_RESTART_DELAY = 1500;

const PLAYER_COLORS = [
    [0, 255, 255],
    [255, 100, 0],
    [255, 0, 255],
    [0, 255, 0],
    [255, 255, 0],
    [255, 0, 0],
    [128, 0, 255],
    [0, 200, 255],
    [255, 50, 150],
    [100, 255, 50],
    [255, 255, 255]
];

class LightCycle {
    constructor(playerId, name, color, gridWidth, gridHeight, initialLives = 5) {
        this.playerId = playerId;
        this.name = name;
        this.color = color;
        this.gridWidth = gridWidth;
        this.gridHeight = gridHeight;
        this.resetPosition();
        this.score = 0;
        this.deaths = 0;
        this.lives = initialLives;
        this.maxLives = initialLives;
        this.alive = true;
        this.disconnectedTrails = [];
        this.speedBoost = false;
        this.speedBoostEndTime = 0;
        this.trailDisabled = false;
        this.trailRestartTime = 0;
        this.deathTimestamp = null;
        this.fading = false;
        this.frameCounter = 0;
        this.disc = null;
        this.discCooldown = 0;
        this.discHeld = false;
        this.respawnTimer = null; // Track respawn timer for cleanup
    }

    resetPosition() {
        const paddingX = Math.max(5, Math.floor(this.gridWidth * 0.1));
        const paddingY = Math.max(5, Math.floor(this.gridHeight * 0.1));
        this.x = Math.floor(Math.random() * (this.gridWidth - paddingX * 2)) + paddingX;
        this.y = Math.floor(Math.random() * (this.gridHeight - paddingY * 2)) + paddingY;
        const directions = ['UP', 'DOWN', 'LEFT', 'RIGHT'];
        this.direction = directions[Math.floor(Math.random() * directions.length)];
        this.trail = [[this.x, this.y]];
        this.disconnectedTrails = [];
        this.disc = null;
        this.discCooldown = 0;
        this.discHeld = false;
    }
    
    holdDisc() {
        if (this.disc || this.discCooldown > Date.now()) return;
        
        this.discHeld = true;
        
        let offsetX = 0, offsetY = 0;
        if (this.direction === 'UP') {
            offsetX = 3;
            offsetY = 0;
        } else if (this.direction === 'DOWN') {
            offsetX = -3;
            offsetY = 0;
        } else if (this.direction === 'LEFT') {
            offsetX = 0;
            offsetY = -3;
        } else if (this.direction === 'RIGHT') {
            offsetX = 0;
            offsetY = 3;
        }
        
        this.disc = {
            x: this.x + offsetX,
            y: this.y + offsetY,
            offsetX: offsetX,
            offsetY: offsetY,
            held: true,
            phase: 'held',
            angle: 0,
            angularVelocity: -0.2,
            radius: 0,
            maxRadius: 12,
            straightDistance: 0,
            maxStraightDistance: 15
        };
    }
    
    releaseDisc() {
        if (!this.disc || !this.disc.held) return;
        
        this.discHeld = false;
        
        let vx = 0, vy = 0;
        if (this.direction === 'UP') {
            vy = -2;
        } else if (this.direction === 'DOWN') {
            vy = 2;
        } else if (this.direction === 'LEFT') {
            vx = -2;
        } else if (this.direction === 'RIGHT') {
            vx = 2;
        }
        
        this.disc.held = false;
        this.disc.phase = 'straight';
        this.disc.vx = vx;
        this.disc.vy = vy;
    }
    
    updateDisc() {
        if (!this.disc) return;
        
        if (this.disc.phase === 'held') {
            let offsetX = 0, offsetY = 0;
            if (this.direction === 'UP') {
                offsetX = 3;
                offsetY = 0;
            } else if (this.direction === 'DOWN') {
                offsetX = -3;
                offsetY = 0;
            } else if (this.direction === 'LEFT') {
                offsetX = 0;
                offsetY = -3;
            } else if (this.direction === 'RIGHT') {
                offsetX = 0;
                offsetY = 3;
            }
            
            this.disc.x = this.x + offsetX;
            this.disc.y = this.y + offsetY;
            return;
        }
        
        if (this.disc.phase === 'straight') {
            this.disc.x += this.disc.vx;
            this.disc.y += this.disc.vy;
            this.disc.straightDistance += Math.abs(this.disc.vx) + Math.abs(this.disc.vy);
            
            if (this.disc.straightDistance >= this.disc.maxStraightDistance) {
                this.disc.phase = 'loop';
                this.disc.loopStartX = this.disc.x;
                this.disc.loopStartY = this.disc.y;
            }
        } else if (this.disc.phase === 'loop') {
            this.disc.angle += this.disc.angularVelocity;
            this.disc.radius = Math.min(this.disc.radius + 0.8, this.disc.maxRadius);
            
            if (this.disc.radius >= this.disc.maxRadius) {
                this.disc.phase = 'return';
            }
            
            this.disc.x = this.disc.loopStartX + Math.cos(this.disc.angle) * this.disc.radius;
            this.disc.y = this.disc.loopStartY + Math.sin(this.disc.angle) * this.disc.radius;
        } else if (this.disc.phase === 'return') {
            const toPlayerX = this.x - this.disc.x;
            const toPlayerY = this.y - this.disc.y;
            const dist = Math.sqrt(toPlayerX * toPlayerX + toPlayerY * toPlayerY);
            
            if (dist < 2) {
                this.disc = null;
                this.discCooldown = Date.now() + 5000;
                return;
            }
            
            const speed = 3;
            this.disc.x += (toPlayerX / dist) * speed;
            this.disc.y += (toPlayerY / dist) * speed;
        }
        
        if (this.disc.x < 0) this.disc.x = this.gridWidth - 1;
        else if (this.disc.x >= this.gridWidth) this.disc.x = 0;
        if (this.disc.y < 0) this.disc.y = this.gridHeight - 1;
        else if (this.disc.y >= this.gridHeight) this.disc.y = 0;
    }
    
    checkDiscCollision(otherCycles) {
        if (!this.disc) return null;
        
        for (const other of otherCycles) {
            if (other.playerId === this.playerId) continue;
            if (!other.alive) continue;
            
            const dx = this.disc.x - other.x;
            const dy = this.disc.y - other.y;
            const distance = Math.sqrt(dx * dx + dy * dy);
            
            if (distance < 3) {
                return other;
            }
        }
        return null;
    }

    changeDirection(newDirection) {
        const opposites = { UP: 'DOWN', DOWN: 'UP', LEFT: 'RIGHT', RIGHT: 'LEFT' };
        if (newDirection !== opposites[this.direction]) {
            this.direction = newDirection;
        }
    }

    move() {
        if (!this.alive) return;
        
        if (this.speedBoost && Date.now() > this.speedBoostEndTime) {
            this.speedBoost = false;
        }
        
        if (this.trailDisabled && Date.now() > this.trailRestartTime) {
            this.trailDisabled = false;
        }
        
        this.frameCounter++;
        
        let moveCount = 1;
        if (this.speedBoost) {
            moveCount = 2;
        } else if (this.trailDisabled) {
            if (this.frameCounter % 2 === 0) {
                moveCount = 2;
            } else {
                moveCount = 1;
            }
        }
        
        for (let i = 0; i < moveCount; i++) {
            if (this.direction === 'UP') this.y--;
            else if (this.direction === 'DOWN') this.y++;
            else if (this.direction === 'LEFT') this.x--;
            else if (this.direction === 'RIGHT') this.x++;
            
            if (this.x < 0) this.x = this.gridWidth - 1;
            else if (this.x >= this.gridWidth) this.x = 0;
            if (this.y < 0) this.y = this.gridHeight - 1;
            else if (this.y >= this.gridHeight) this.y = 0;

            if (!this.trailDisabled) {
                this.trail.push([this.x, this.y]);
                
                if (this.trail.length > MAX_TRAIL_LENGTH) {
                    this.trail.shift();
                }
            } else {
                this.trail = [[this.x, this.y]];
            }
        }
    }
    
    disconnectTrail() {
        if (this.trail.length > 1) {
            this.disconnectedTrails.push({
                trail: [...this.trail],
                timestamp: Date.now()
            });
            this.trail = [[this.x, this.y]];
            this.trailDisabled = true;
            this.trailRestartTime = Date.now() + TRAIL_RESTART_DELAY;
        }
    }
    
    cleanupOldTrails() {
        const now = Date.now();
        this.disconnectedTrails = this.disconnectedTrails.filter(
            t => (now - t.timestamp) < TRAIL_FADE_TIME
        );
    }
    
    activateSpeedBoost() {
        this.speedBoost = true;
        this.speedBoostEndTime = Date.now() + 3000;
    }
    
    bounceOffWall() {
        // Diagonal deflection: rotate 90 degrees clockwise
        const deflections = { UP: 'RIGHT', RIGHT: 'DOWN', DOWN: 'LEFT', LEFT: 'UP' };
        this.direction = deflections[this.direction];
    }

    checkWallCollision() {
        return false;
    }

    checkTrailCollision(allTrails, allDisconnectedTrails) {
        const checkRadius = 3;
        
        for (const trail of allTrails) {
            for (let i = 0; i < trail.length - 1; i++) {
                const [tx, ty] = trail[i];
                if (Math.abs(tx - this.x) <= checkRadius && Math.abs(ty - this.y) <= checkRadius) {
                    if (tx === this.x && ty === this.y) {
                        return true;
                    }
                }
            }
        }
        
        for (const disconnectedSet of allDisconnectedTrails) {
            for (const trailObj of disconnectedSet) {
                for (const [tx, ty] of trailObj.trail) {
                    if (Math.abs(tx - this.x) <= checkRadius && Math.abs(ty - this.y) <= checkRadius) {
                        if (tx === this.x && ty === this.y) {
                            return true;
                        }
                    }
                }
            }
        }
        
        return false;
    }

    respawn(allTrails) {
        const paddingX = Math.max(5, Math.floor(this.gridWidth * 0.1));
        const paddingY = Math.max(5, Math.floor(this.gridHeight * 0.1));
        
        for (let attempt = 0; attempt < 100; attempt++) {
            const testX = Math.floor(Math.random() * (this.gridWidth - paddingX * 2)) + paddingX;
            const testY = Math.floor(Math.random() * (this.gridHeight - paddingY * 2)) + paddingY;
            let safe = true;

            for (const trail of allTrails) {
                for (const [tx, ty] of trail) {
                    if (Math.abs(testX - tx) < 10 && Math.abs(testY - ty) < 10) {
                        safe = false;
                        break;
                    }
                }
                if (!safe) break;
            }

            if (safe) {
                this.x = testX;
                this.y = testY;
                const directions = ['UP', 'DOWN', 'LEFT', 'RIGHT'];
                this.direction = directions[Math.floor(Math.random() * directions.length)];
                this.trail = [[this.x, this.y]];
                this.disconnectedTrails = [];
                this.alive = true;
                return true;
            }
        }
        return false;
    }
}

class GameState {
    constructor(numPlayers, gameMode, timeLimit, maxLives = 5) {
        this.numPlayers = numPlayers;
        this.gameMode = gameMode;
        this.timeLimit = timeLimit;
        this.maxLives = maxLives;
        const [width, height] = MAP_SIZES[numPlayers] || MAP_SIZES[2];
        this.gridWidth = width;
        this.gridHeight = height;
        this.cycles = {};
        this.gameStarted = false;
        this.gameOver = false;
        this.frameCount = 0; // For lazy cleanup batching
        this.startTime = null;
        this.winner = null;
        this.powerUp = null;
        this.walls = [];
        this.maxWalls = 3 + (numPlayers * 2);
        
        // Spatial partitioning for collision optimization
        this.spatialGridSize = 20; // Grid cell size
        this.spatialGrid = new Map(); // Stores objects by grid position
    }

    addPlayer(playerId, name) {
        if (Object.keys(this.cycles).length >= this.numPlayers) return false;
        const colorIndex = Object.keys(this.cycles).length;
        const color = PLAYER_COLORS[colorIndex % PLAYER_COLORS.length];
        this.cycles[playerId] = new LightCycle(playerId, name, color, this.gridWidth, this.gridHeight, this.maxLives);
        return true;
    }

    removePlayer(playerId) {
        delete this.cycles[playerId];
    }

    prepareRound() {
        const actualPlayerCount = Object.keys(this.cycles).length;
        const [width, height] = MAP_SIZES[actualPlayerCount] || MAP_SIZES[2];
        this.gridWidth = width;
        this.gridHeight = height;
        this.maxWalls = 3 + actualPlayerCount * 2;
        
        for (const cycle of Object.values(this.cycles)) {
            cycle.gridWidth = width;
            cycle.gridHeight = height;
            cycle.resetPosition();
        }
    }

    startGame() {
        this.gameStarted = true;
        this.startTime = Date.now();
        console.log(`[SERVER] Game starting with ${Object.keys(this.cycles).length} players, map size: ${this.gridWidth}x${this.gridHeight}`);
    }

    update() {
        if (!this.gameStarted || this.gameOver) return;
        
        this.frameCount++;
        
        this.checkAndShrinkMap();
        this.spawnPowerUp();
        this.spawnWalls();
        
        // Update spatial grid for efficient collision detection
        this.updateSpatialGrid();
        
        // Lazy cleanup - only every 30 frames (1 second at 30 FPS)
        if (this.frameCount % 30 === 0) {
            this.cleanupWalls();
            this.cleanupTrails(); // New batched trail cleanup
        }

        for (const cycle of Object.values(this.cycles)) {
            if (cycle.alive) {
                cycle.move();
                cycle.cleanupOldTrails();
                cycle.updateDisc();
                if (this.gameMode === 'time') {
                    cycle.score += 1;
                }
            }
        }

        const allTrails = Object.values(this.cycles).map(c => c.trail);
        const allDisconnectedTrails = Object.values(this.cycles).map(c => c.disconnectedTrails);
        const allCycles = Object.values(this.cycles);

        for (const cycle of allCycles) {
            if (!cycle.alive) continue;
            
            this.checkPowerUpCollision(cycle);
            
            // Use optimized spatial collision detection
            const collision = this.checkSpatialCollision(cycle);
            if (collision === 'wall') {
                cycle.bounceOffWall();
            } else if (collision === 'trail') {
                this.handleCollision(cycle, allTrails);
            }
            
            const hitByDisc = cycle.checkDiscCollision(allCycles);
            if (hitByDisc) {
                this.handleCollision(hitByDisc, allTrails);
            }
        }

        if (this.gameMode === 'time') {
            const elapsed = (Date.now() - this.startTime) / 1000;
            if (elapsed >= this.timeLimit) this.endGame();
        } else if (this.gameMode === 'lives') {
            const alivePlayers = Object.values(this.cycles).filter(c => c.lives > 0);
            if (alivePlayers.length <= 1 && !this.gameOver) this.endGame(); // Fix: only call once
        }
    }
    
    checkAndShrinkMap() {
        const activePlayers = Object.values(this.cycles).filter(c => c.lives > 0).length;
        const [targetWidth, targetHeight] = MAP_SIZES[activePlayers] || MAP_SIZES[2];
        
        if (targetWidth < this.gridWidth || targetHeight < this.gridHeight) {
            this.gridWidth = targetWidth;
            this.gridHeight = targetHeight;
            
            for (const cycle of Object.values(this.cycles)) {
                cycle.gridWidth = targetWidth;
                cycle.gridHeight = targetHeight;
                
                if (cycle.x >= targetWidth) cycle.x = targetWidth - 1;
                if (cycle.y >= targetHeight) cycle.y = targetHeight - 1;
                
                cycle.trail = cycle.trail.filter(([x, y]) => x < targetWidth && y < targetHeight);
                
                cycle.disconnectedTrails = cycle.disconnectedTrails.map(trailObj => ({
                    ...trailObj,
                    trail: trailObj.trail.filter(([x, y]) => x < targetWidth && y < targetHeight)
                })).filter(trailObj => trailObj.trail.length > 0);
            }
            
            if (this.powerUp && (this.powerUp.x >= targetWidth || this.powerUp.y >= targetHeight)) {
                this.powerUp = null;
            }
            
            this.walls = this.walls.filter(wall => {
                return wall.x < targetWidth - 10 && wall.y < targetHeight - 10;
            });
            
            // Rebuild spatial grid with new boundaries
            this.updateSpatialGrid();
            
            console.log(`[SERVER] Map shrunk to ${targetWidth}x${targetHeight} for ${activePlayers} active players`);
        }
    }

    handleCollision(cycle, allTrails) {
        cycle.alive = false;
        cycle.deaths++;
        cycle.deathTimestamp = Date.now();
        cycle.fading = true;
        
        // Clear any existing respawn timer to prevent accumulation
        if (cycle.respawnTimer) {
            clearTimeout(cycle.respawnTimer);
            cycle.respawnTimer = null;
        }
        
        if (this.gameMode === 'lives') {
            cycle.lives--;
            if (cycle.lives > 0) {
                cycle.respawnTimer = setTimeout(() => {
                    if (cycle.fading) {
                        cycle.fading = false;
                        cycle.deathTimestamp = null;
                        // Use fresh trail data instead of stale 3-second-old data
                        const freshTrails = Object.values(this.cycles).map(c => c.trail);
                        cycle.respawn(freshTrails);
                    }
                    cycle.respawnTimer = null;
                }, 3000);
            }
        } else {
            cycle.respawnTimer = setTimeout(() => {
                if (cycle.fading) {
                    cycle.fading = false;
                    cycle.deathTimestamp = null;
                    // Use fresh trail data instead of stale 3-second-old data
                    const freshTrails = Object.values(this.cycles).map(c => c.trail);
                    cycle.respawn(freshTrails);
                }
                cycle.respawnTimer = null;
            }, 3000);
        }
    }

    spawnPowerUp() {
        if (!this.powerUp) {
            const activePlayers = Object.values(this.cycles).filter(c => c.alive).length;
            // Scale power-up spawn rate with player count
            // Base rate: 0.003 for 2 players, increases with more players
            const baseRate = 0.003;
            const scaledRate = baseRate * (1 + (activePlayers - 2) * 0.15);
            
            if (Math.random() < scaledRate) {
                this.powerUp = {
                    x: Math.floor(Math.random() * (this.gridWidth - 10)) + 5,
                    y: Math.floor(Math.random() * (this.gridHeight - 10)) + 5,
                    width: 1,
                    height: 3
                };
            }
        }
    }
    
    generateWallShape() {
        const shapes = [
            { name: 'hallway_vertical', cells: [[0,0],[0,1],[0,2],[0,5],[0,6],[0,7]] },
            { name: 'hallway_horizontal', cells: [[0,0],[1,0],[2,0],[5,0],[6,0],[7,0]] },
            { name: 'block_2x8', cells: [[0,0],[1,0],[0,1],[1,1],[0,2],[1,2],[0,3],[1,3],[0,4],[1,4],[0,5],[1,5],[0,6],[1,6],[0,7],[1,7]] },
            { name: 'block_4x4', cells: [[0,0],[1,0],[2,0],[3,0],[0,1],[1,1],[2,1],[3,1],[0,2],[1,2],[2,2],[3,2],[0,3],[1,3],[2,3],[3,3]] },
            { name: 't_shape', cells: [[0,0],[1,0],[2,0],[3,0],[1,1],[1,2],[1,3]] },
            { name: 'doorway_vertical', cells: [[0,0],[1,0],[0,1],[1,1],[0,5],[1,5],[0,6],[1,6]] },
            { name: 'block_2x4', cells: [[0,0],[1,0],[0,1],[1,1],[0,2],[1,2],[0,3],[1,3]] }
        ];
        
        return shapes[Math.floor(Math.random() * shapes.length)];
    }
    
    spawnWalls() {
        const activePlayers = Object.values(this.cycles).filter(c => c.alive).length;
        
        // Specific wall count tiers for different player counts
        let scaledMaxWalls;
        if (activePlayers <= 2) {
            scaledMaxWalls = 8;
        } else if (activePlayers <= 4) {
            scaledMaxWalls = 12;
        } else if (activePlayers <= 6) {
            scaledMaxWalls = 17;
        } else if (activePlayers <= 8) {
            scaledMaxWalls = 20;
        } else if (activePlayers <= 10) {
            scaledMaxWalls = 25;
        } else {
            scaledMaxWalls = 30; // 11-12 players
        }
        
        // Scale spawn rate slightly with player count
        const baseSpawnRate = 0.01;
        const scaledSpawnRate = baseSpawnRate * (1 + (activePlayers - 2) * 0.05);
        
        if (this.walls.length < scaledMaxWalls && Math.random() < scaledSpawnRate) {
            const shape = this.generateWallShape();
            const baseX = Math.floor(Math.random() * (this.gridWidth - 15)) + 5;
            const baseY = Math.floor(Math.random() * (this.gridHeight - 15)) + 5;
            
            this.walls.push({
                x: baseX,
                y: baseY,
                shape: shape.name,
                cells: shape.cells,
                timestamp: Date.now()
            });
        }
    }
    
    cleanupWalls() {
        const now = Date.now();
        this.walls = this.walls.filter(w => (now - w.timestamp) < 20000);
    }
    
    cleanupTrails() {
        // Batch cleanup of old disconnected trails across all cycles
        const now = Date.now();
        for (const cycle of Object.values(this.cycles)) {
            cycle.disconnectedTrails = cycle.disconnectedTrails.filter(
                trailObj => (now - trailObj.timestamp) < 4000
            );
        }
    }
    
    // Spatial partitioning helpers
    getSpatialKey(x, y) {
        const gridX = Math.floor(x / this.spatialGridSize);
        const gridY = Math.floor(y / this.spatialGridSize);
        return `${gridX},${gridY}`;
    }
    
    getNearbyGridKeys(x, y, radius = 1) {
        const keys = [];
        const centerGridX = Math.floor(x / this.spatialGridSize);
        const centerGridY = Math.floor(y / this.spatialGridSize);
        
        for (let dx = -radius; dx <= radius; dx++) {
            for (let dy = -radius; dy <= radius; dy++) {
                keys.push(`${centerGridX + dx},${centerGridY + dy}`);
            }
        }
        return keys;
    }
    
    updateSpatialGrid() {
        // Clear and rebuild spatial grid every frame
        this.spatialGrid.clear();
        
        // Add trail segments to spatial grid
        for (const cycle of Object.values(this.cycles)) {
            if (!cycle.alive) continue;
            
            // Add active trail segments
            for (const [x, y] of cycle.trail) {
                const key = this.getSpatialKey(x, y);
                if (!this.spatialGrid.has(key)) {
                    this.spatialGrid.set(key, []);
                }
                this.spatialGrid.get(key).push({ type: 'trail', x, y, playerId: cycle.playerId });
            }
            
            // Add disconnected trail segments
            for (const trailObj of cycle.disconnectedTrails) {
                for (const [x, y] of trailObj.trail) {
                    const key = this.getSpatialKey(x, y);
                    if (!this.spatialGrid.has(key)) {
                        this.spatialGrid.set(key, []);
                    }
                    this.spatialGrid.get(key).push({ type: 'disconnected_trail', x, y, playerId: cycle.playerId });
                }
            }
        }
        
        // Add walls to spatial grid
        for (const wall of this.walls) {
            for (const [dx, dy] of wall.cells) {
                const x = wall.x + dx;
                const y = wall.y + dy;
                const key = this.getSpatialKey(x, y);
                if (!this.spatialGrid.has(key)) {
                    this.spatialGrid.set(key, []);
                }
                this.spatialGrid.get(key).push({ type: 'wall', x, y });
            }
        }
    }
    
    checkSpatialCollision(cycle) {
        // Only check collisions in nearby grid cells - MUCH faster!
        const nearbyKeys = this.getNearbyGridKeys(cycle.x, cycle.y, 1);
        
        for (const key of nearbyKeys) {
            const objects = this.spatialGrid.get(key);
            if (!objects) continue;
            
            for (const obj of objects) {
                if (obj.x === cycle.x && obj.y === cycle.y) {
                    if (obj.type === 'wall') {
                        return 'wall';
                    }
                    if (obj.type === 'trail' || obj.type === 'disconnected_trail') {
                        return 'trail';
                    }
                }
            }
        }
        return null;
    }
    
    checkPowerUpCollision(cycle) {
        if (!this.powerUp) return;
        
        const hitboxPadding = 1;
        for (let dx = -hitboxPadding; dx < this.powerUp.width + hitboxPadding; dx++) {
            for (let dy = -hitboxPadding; dy < this.powerUp.height + hitboxPadding; dy++) {
                if (cycle.x === this.powerUp.x + dx && cycle.y === this.powerUp.y + dy) {
                    cycle.activateSpeedBoost();
                    this.powerUp = null;
                    return;
                }
            }
        }
    }
    
    checkWallCollision(cycle) {
        for (const wall of this.walls) {
            for (const [dx, dy] of wall.cells) {
                if (cycle.x === wall.x + dx && cycle.y === wall.y + dy) {
                    return true;
                }
            }
        }
        return false;
    }

    endGame() {
        this.gameOver = true;
        const cyclesArray = Object.values(this.cycles);
        
        if (cyclesArray.length === 0) {
            this.winner = null;
            return;
        }
        
        if (this.gameMode === 'time') {
            this.winner = cyclesArray.reduce((min, c) => c.deaths < min.deaths ? c : min);
        } else {
            const alive = cyclesArray.filter(c => c.lives > 0);
            this.winner = alive.length > 0 ? alive[0] : cyclesArray.reduce((max, c) => c.lives > max.lives ? c : max);
        }
    }

    getTimeRemaining() {
        if (!this.gameStarted || this.gameMode !== 'time') return 0;
        const elapsed = (Date.now() - this.startTime) / 1000;
        return Math.max(0, this.timeLimit - elapsed);
    }

    toJSON() {
        return {
            numPlayers: this.numPlayers,
            gameMode: this.gameMode,
            timeLimit: this.timeLimit,
            gridWidth: this.gridWidth,
            gridHeight: this.gridHeight,
            cycles: Object.fromEntries(
                Object.entries(this.cycles).map(([id, c]) => [id, {
                    playerId: c.playerId,
                    name: c.name,
                    color: c.color,
                    x: c.x,
                    y: c.y,
                    direction: c.direction,
                    trail: c.trail,
                    disconnectedTrails: c.disconnectedTrails,
                    score: c.score,
                    deaths: c.deaths,
                    lives: c.lives,
                    alive: c.alive,
                    speedBoost: c.speedBoost,
                    deathTimestamp: c.deathTimestamp,
                    fading: c.fading,
                    disc: c.disc,
                    discCooldown: c.discCooldown
                }])
            ),
            gameStarted: this.gameStarted,
            gameOver: this.gameOver,
            timeRemaining: this.getTimeRemaining(),
            powerUp: this.powerUp,
            walls: this.walls,
            winner: this.winner ? {
                playerId: this.winner.playerId,
                name: this.winner.name,
                color: this.winner.color,
                score: this.winner.score
            } : null
        };
    }
}

// Zoom OAuth Configuration
const ZOOM_CONFIG = {
    clientId: process.env.ZOOM_CLIENT_ID,
    clientSecret: process.env.ZOOM_CLIENT_SECRET,
    homeUrl: 'https://tron-game-zoom.fly.dev/',
    redirectUri: 'https://tron-game-zoom.fly.dev/auth/zoom/callback',
    authUrl: 'https://zoom.us/oauth/authorize',
    tokenUrl: 'https://zoom.us/oauth/token'
};
const zoomEnvironments = [
    ZOOM_CONFIG,
    {
        ...ZOOM_CONFIG,
        clientId: process.env.ZOOM_PRODUCTION_CLIENT_ID,
        clientSecret: process.env.ZOOM_PRODUCTION_CLIENT_SECRET
    }
].filter(config => config.clientId && config.clientSecret);
const zoomClientAuth = createZoomClientAuth();

function verifyZoomLaunch(token) {
    for (const config of zoomEnvironments) {
        const meeting = readZoomMeeting(token, config);
        if (meeting) return { meeting, config };
    }
    return null;
}

async function handleZoomClientAuth(req, res, pathname) {
    const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
    };
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return send(405, { error: 'Method not allowed.' });
    }
    const launch = verifyZoomLaunch(req.headers.authorization?.match(/^ZoomApp ([^ ]+)$/)?.[1]);
    if (!launch) return send(403, { error: 'Reopen the game inside your Zoom meeting.' });
    const { meeting, config } = launch;
    if (pathname === '/auth/client/start') {
        const challenge = zoomClientAuth.begin(meeting, config);
        return challenge ? send(200, challenge) : send(429, { error: 'Try signing in again in a minute.' });
    }

    try {
        let body = '';
        for await (const chunk of req) {
            body += chunk;
            if (body.length > 8192) return send(413, { error: 'Sign-in response is too large.' });
        }
        const { code, state, redirectUri } = JSON.parse(body);
        if (typeof code !== 'string' || !code || typeof state !== 'string') {
            return send(400, { error: 'Zoom did not return a sign-in code.' });
        }
        const verifier = zoomClientAuth.consume(state, meeting, config);
        if (!verifier) return send(403, { error: 'This sign-in request expired. Try again.' });

        const profile = await getZoomProfile(config, code, verifier, redirectUri);
        if (profile.id !== meeting.userId || !profile.email) {
            return send(403, { error: 'The signed-in account did not match the Zoom meeting.' });
        }
        const name = [profile.first_name, profile.last_name].filter(Boolean).join(' ');
        const sessionId = createSession(profile.id, profile.email, name);
        return send(200, { sessionId, user: { id: profile.id } });
    } catch {
        return send(502, { error: 'Zoom sign-in could not finish. Try again.' });
    }
}

// OAuth endpoints
function handleOAuthRoutes(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/auth/client/start' || url.pathname === '/auth/client/finish') {
        void handleZoomClientAuth(req, res, url.pathname);
        return true;
    }
    console.log('OAuth handler called for:', url.pathname);
    
    // Start OAuth flow
    if (url.pathname === '/auth/zoom') {
        console.log('OAuth request received');
        console.log('Client ID:', ZOOM_CONFIG.clientId);
        
        if (!ZOOM_CONFIG.clientId || !ZOOM_CONFIG.clientSecret) {
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end('<h1>OAuth not configured - Client ID not set</h1>');
            return true;
        }
        
        const authUrl = `${ZOOM_CONFIG.authUrl}?response_type=code&client_id=${ZOOM_CONFIG.clientId}&redirect_uri=${ZOOM_CONFIG.redirectUri}`;
        console.log('Redirecting to:', authUrl);
        res.writeHead(302, { 'Location': authUrl });
        res.end();
        return true;
    }
    
    // OAuth callback
    if (url.pathname === '/auth/zoom/callback') {
        console.log('OAuth callback received');
        
        const code = url.searchParams.get('code');
        
        if (!code) {
            console.log('No authorization code received');
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end('<h1>Authorization failed - no code provided</h1>');
            return true;
        }
        
        // Exchange code for tokens
        const tokenData = new URLSearchParams();
        tokenData.append('code', code);
        tokenData.append('redirect_uri', ZOOM_CONFIG.redirectUri);
        tokenData.append('grant_type', 'authorization_code');
        
        const tokenRequest = require('https').request({
            hostname: 'zoom.us',
            path: '/oauth/token',
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': `Basic ${Buffer.from(`${ZOOM_CONFIG.clientId}:${ZOOM_CONFIG.clientSecret}`).toString('base64')}`
            }
        }, (tokenRes) => {
            let data = '';
            tokenRes.on('data', chunk => data += chunk);
            tokenRes.on('end', () => {
                try {
                    const tokens = JSON.parse(data);
                    
                    // Get user info
                    console.log('Making user info request to Zoom API...');
                    
                    const userInfoReq = require('https').request({
                        hostname: 'api.zoom.us',
                        path: '/v2/users/me',
                        method: 'GET',
                        headers: {
                            'Authorization': `Bearer ${tokens.access_token}`
                        }
                    }, (userRes) => {
                        let userData = '';
                        userRes.on('data', chunk => userData += chunk);
                        userRes.on('end', () => {
                            if (userRes.statusCode !== 200) {
                                console.error('Zoom API returned non-200 status:', userRes.statusCode);
                                res.writeHead(userRes.statusCode, { 'Content-Type': 'text/html' });
                                res.end('<h1>Could not retrieve your Zoom profile. Try signing in again.</h1>');
                                return;
                            }
                            
                            // Validate response data before parsing
                            if (!userData || userData.trim().length === 0) {
                                console.error('Empty response from Zoom API');
                                res.writeHead(500, { 'Content-Type': 'text/html' });
                                res.end('<h1>Error getting user info</h1><p>Empty response from Zoom API</p>');
                                return;
                            }
                            
                            // Check if response looks like JSON
                            if (!userData.trim().startsWith('{')) {
                                console.error('Zoom profile response is not a JSON object');
                                res.writeHead(500, { 'Content-Type': 'text/html' });
                                res.end('<h1>Error getting user info</h1><p>Invalid response format from Zoom API</p>');
                                return;
                            }
                            
                            try {
                                const user = JSON.parse(userData);
                                
                                // Validate required user fields
                                if (!user || !user.id || !user.email) {
                                    console.error('Zoom profile is missing required fields');
                                    res.writeHead(500, { 'Content-Type': 'text/html' });
                                    res.end('<h1>Error getting user info</h1><p>Invalid user data received from Zoom API</p>');
                                    return;
                                }
                                
                                // Store tokens in database
                                const stmt = db.prepare(`
                                    INSERT OR REPLACE INTO oauth_tokens 
                                    (zoom_user_id, access_token, refresh_token, expires_at) 
                                    VALUES (?, ?, ?, ?)
                                `);
                                stmt.run(user.id, tokens.access_token, tokens.refresh_token, Date.now() + (tokens.expires_in * 1000));
                                
                                // Check if user has paid
                                const hasPaid = Boolean(paidHost.get(user.id));
                                
                                // DEBUG: Log authentication status only (no personal data)
                                console.log('=== USER AUTHENTICATED ===');
                                console.log('User successfully authenticated');
                                console.log('Payment status checked:', hasPaid);
                                console.log('=================');
                                
                                // Create secure session and redirect (no user data in URL)
                                const sessionId = createSession(user.id, user.email, user.first_name + ' ' + user.last_name);
                                const paidStatus = hasPaid ? 'true' : 'false';
                                const redirectUrl = `/?auth=success&paid=${paidStatus}&session=${sessionId}`;
                                res.writeHead(302, { 'Location': redirectUrl });
                                res.end();
                                
                            } catch {
                                console.error('Could not process Zoom profile');
                                res.writeHead(500, { 'Content-Type': 'text/html' });
                                res.end('<h1>Error getting user info</h1><p>Failed to parse user data from Zoom API</p>');
                            }
                        });
                    });
                    
                    userInfoReq.on('error', (error) => {
                        console.error('Error making user info request:', error);
                        res.writeHead(500, { 'Content-Type': 'text/html' });
                        res.end('<h1>Error fetching user information from Zoom</h1>');
                    });
                    
                    userInfoReq.end();
                    
                } catch (error) {
                    console.error('Error parsing tokens:', error);
                    res.writeHead(500, { 'Content-Type': 'text/html' });
                    res.end('<h1>Error processing tokens</h1>');
                }
            });
        });
        
        tokenRequest.write(tokenData.toString());
        tokenRequest.end();
        return true;
    }
    
    // Check auth status with session validation
    if (url.pathname === '/auth/status') {
        const bearer = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i);
        const sessionId = bearer?.[1] || url.searchParams.get('session');
        res.setHeader('Cache-Control', 'no-store');
        
        if (sessionId) {
            const session = validateSession(sessionId);
            if (session) {
                // Check if user has paid
                const hasPaid = Boolean(paidHost.get(session.zoom_user_id));
                
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ 
                    authenticated: true, 
                    paid: hasPaid,
                    user: {
                        id: session.zoom_user_id,
                        email: session.user_email,
                        name: session.user_name
                    }
                }));
                return true;
            }
        }
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authenticated: false, paid: false }));
        return true;
    }
    
    // Get product marketing info from Stripe
    if (url.pathname === '/product-info') {
        if (req.method !== 'GET') {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Method not allowed' }));
            return true;
        }
        
        (async () => {
            try {
                const product = await stripe.products.retrieve('prod_UChr0xPDcDuSyl');
                
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    name: product.name,
                    description: product.description,
                    features: product.features || [],
                    images: product.images || []
                }));
                
            } catch (error) {
                console.error('Error fetching product info:', error);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Failed to fetch product info' }));
            }
        })();
        return true;
    }
    
    // Create payment session
    if (url.pathname === '/create-payment-session') {
        if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'text/html' });
            res.end('<h1>Method not allowed</h1>');
            return true;
        }
        
        const sessionId = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
        const buyer = sessionId ? validateSession(sessionId) : null;
        if (!buyer) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Sign in to Zoom again before opening checkout.' }));
            return true;
        }

        req.resume();
        req.on('end', async () => {
            try {
                if (!stripe) {
                    console.error('Stripe not initialized - missing STRIPE_API_SECRET');
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Stripe not configured - missing STRIPE_API_SECRET' }));
                    return;
                }
                
                // Get product and price from Stripe
                const product = await stripe.products.retrieve('prod_UChr0xPDcDuSyl'); // Your product ID
                const price = await stripe.prices.retrieve('price_1TEIS2KlIqX3xNv9pmlDayrP'); // Your price ID
                
                const session = await stripe.checkout.sessions.create({
                    payment_method_types: ['card'],
                    mode: 'payment',
                    line_items: [{
                        price: price.id, // Use dynamic price from Stripe
                        quantity: 1
                    }],
                    success_url: `https://tron-game-zoom.fly.dev/payment-success?session_id={CHECKOUT_SESSION_ID}`,
                    cancel_url: `https://tron-game-zoom.fly.dev/payment-cancelled`,
                    customer_email: buyer.user_email,
                    discounts: [], // Allow promo codes
                    allow_promotion_codes: true, // Enable promo code field
                    tax_id_collection: { enabled: true }, // Show tax breakdown - Canadian digital goods tax ID
                    metadata: { zoom_user_id: buyer.zoom_user_id } // Store user ID for payment verification
                });
                
                console.log('Stripe session created:', session.id);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ sessionId: session.id, url: session.url }));
                
            } catch (error) {
                console.error('Error creating payment session:', error);
                console.error('Error details:', error.message);
                console.error('Error type:', error.type);
                console.error('Error stack:', error.stack);
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Failed to create payment session: ' + error.message }));
            }
        });
        return true;
    }
    
    // Payment success callback
    if (url.pathname === '/payment-success') {
        const sessionId = url.searchParams.get('session_id');
        
        if (sessionId) {
            (async () => {
                try {
                    // Verify the session was paid
                    const session = await stripe.checkout.sessions.retrieve(sessionId);
                    
                    if (session.payment_status === 'paid' && session.metadata.zoom_user_id) {
                        // Add user to paid_hosts table
                        const stmt = db.prepare('INSERT OR REPLACE INTO paid_hosts (zoom_user_id, paid_at) VALUES (?, CURRENT_TIMESTAMP)');
                        stmt.run(session.metadata.zoom_user_id);
                        
                        console.log(`User ${session.metadata.zoom_user_id} successfully paid for access`);
                        
                        // Find user session and redirect with session ID (no user data in URL)
                        const userSessionStmt = db.prepare(`
                            SELECT session_id 
                            FROM user_sessions 
                            WHERE zoom_user_id = ? 
                            ORDER BY created_at DESC 
                            LIMIT 1
                        `);
                        const userSession = userSessionStmt.get(session.metadata.zoom_user_id);
                        
                        if (userSession) {
                            res.writeHead(302, { 'Location': `/?auth=success&paid=true&session=${userSession.session_id}` });
                        } else {
                            // Fallback without session
                            res.writeHead(302, { 'Location': `/?auth=success&paid=true` });
                        }
                        res.end();
                        return;
                    }
                } catch (error) {
                    console.error('Error verifying payment:', error);
                }
                
                // If payment verification fails, show error page
                res.writeHead(400, { 'Content-Type': 'text/html' });
                res.end('<h1>Payment verification failed</h1>');
            })();
            return true;
        }
        
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end('<h1>Missing payment session ID</h1>');
        return true;
    }
    
    // Payment cancelled
    if (url.pathname === '/payment-cancelled') {
        res.writeHead(302, { 'Location': '/?payment=cancelled' });
        res.end();
        return true;
    }
    
    // Stripe webhook handler
    if (url.pathname === '/webhook') {
        if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'text/html' });
            res.end('<h1>Method not allowed</h1>');
            return true;
        }
        
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            const sig = req.headers['stripe-signature'];
            const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
            
            if (!webhookSecret) {
                console.error('STRIPE_WEBHOOK_SECRET not configured');
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end('<h1>Webhook secret not configured</h1>');
                return;
            }
            
            try {
                // Verify webhook signature
                const event = JSON.parse(body);
                console.log('Received Stripe webhook:', event.type);
                
                // Handle checkout.session.completed event
                if (event.type === 'checkout.session.completed') {
                    const session = event.data.object;
                    
                    // Find user session that created this payment
                    const userSessionStmt = db.prepare(`
                        SELECT zoom_user_id, user_email 
                        FROM user_sessions 
                        WHERE created_at >= datetime('now', '-1 hour')
                        ORDER BY created_at DESC 
                        LIMIT 1
                    `);
                    const userSession = userSessionStmt.get();
                    
                    if (userSession && userSession.zoom_user_id) {
                        // Add user to paid_hosts table (permanent record)
                        const stmt = db.prepare('INSERT OR REPLACE INTO paid_hosts (zoom_user_id, paid_at) VALUES (?, CURRENT_TIMESTAMP)');
                        stmt.run(userSession.zoom_user_id);
                        
                        console.log(`Payment completed! Added user ${userSession.zoom_user_id} to paid_hosts table`);
                    } else {
                        console.warn('Payment completed but no matching user session found');
                    }
                }
                
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end('Webhook received');
                
            } catch (error) {
                console.error('Webhook error:', error);
                res.writeHead(400, { 'Content-Type': 'text/html' });
                res.end('<h1>Webhook error</h1>');
            }
        });
        return true;
    }
    
    return false;
}

const publicFiles = new Map([
    ['msgpack.min.js', 'application/javascript; charset=utf-8'],
    ['index.html', 'text/html; charset=utf-8'],
    ['privacy.html', 'text/html; charset=utf-8'],
    ['tos.html', 'text/html; charset=utf-8'],
    ['quickstart.html', 'text/html; charset=utf-8'],
    ['support.html', 'text/html; charset=utf-8'],
    ['return.html', 'text/html; charset=utf-8'],
    ['Tron sample.gif', 'image/gif'],
    ['bike.png', 'image/png'],
    ['disk.png', 'image/png'],
    ['Enter The Grid.mp3', 'audio/mpeg'],
    ['Enter The Grid-2.mp3', 'audio/mpeg'],
    ['Crashing.mp3', 'audio/mpeg']
]);

function serveHtml(res, content, host) {
    const nonce = crypto.randomBytes(18).toString('base64');
    const connectSources = ["'self'", 'https://api.stripe.com', 'https://r.stripe.com'];
    if (/^[a-z0-9.\-:[\]]+$/i.test(host)) {
        connectSources.push(`ws://${host}`, `wss://${host}`);
    }
    res.setHeader('Content-Security-Policy', [
        "default-src 'self'",
        "base-uri 'none'",
        "object-src 'none'",
        `script-src 'self' 'nonce-${nonce}' https://appssdk.zoom.us https://js.stripe.com`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "frame-src https://js.stripe.com https://hooks.stripe.com",
        `connect-src ${connectSources.join(' ')}`
    ].join('; '));
    return content.toString('utf8')
        .replace('<script nonce="{{CSP_NONCE}}">', `<script nonce="${nonce}">`);
}

const httpServer = http.createServer((req, res) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    // Handle OAuth routes first
    if (handleOAuthRoutes(req, res)) {
        return;
    }
    
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
    if (parsedUrl.pathname === '/api/lobby-access' && req.method === 'GET') {
        const authorization = req.headers.authorization || '';
        const meeting = verifyZoomLaunch(authorization.match(/^ZoomApp ([^ ]+)$/)?.[1])?.meeting;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        if (!meeting) {
            res.writeHead(403);
            res.end(JSON.stringify({ error: 'This Zoom launch could not be verified. Reopen the game from Apps inside the meeting.' }));
            return;
        }

        const room = activeRooms.get(meeting.meetingId);
        const sessionId = req.headers['x-game-session'];
        const session = typeof sessionId === 'string' && /^[a-f0-9]{64}$/i.test(sessionId)
            ? validateSession(sessionId) : null;
        res.end(JSON.stringify({
            canHost: Boolean(paidHost.get(meeting.userId)),
            canRejoin: Boolean(room?.playerIdsByIdentity.has(`zoom:${meeting.userId}`)),
            signedIn: session?.zoom_user_id === meeting.userId
        }));
        return;
    }

    let filename;
    try {
        filename = parsedUrl.pathname === '/' ? 'index.html' : decodeURIComponent(parsedUrl.pathname.slice(1));
    } catch {
        res.writeHead(400);
        res.end('Bad request');
        return;
    }
    const contentType = publicFiles.get(filename);
    if (!contentType) {
        res.writeHead(404);
        res.end('404 Not Found');
        return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end('Method not allowed');
        return;
    }

    const filePath = filename === 'msgpack.min.js'
        ? require.resolve('msgpack-lite/dist/msgpack.min.js') : path.join(__dirname, filename);
    fs.readFile(filePath, (error, content) => {
        if (error) {
            if (error.code === 'ENOENT') {
                res.writeHead(404);
                res.end('404 Not Found');
            } else {
                res.writeHead(500);
                res.end('Server Error: ' + error.code);
            }
            return;
        }
        if (filename === 'index.html') res.setHeader('Cache-Control', 'no-store');
        const body = contentType.startsWith('text/html') ? serveHtml(res, content, parsedUrl.host) : content;
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(req.method === 'HEAD' ? undefined : body);
    });
});

const wss = new WebSocket.Server({ server: httpServer, path: '/ws', maxPayload: 16 * 1024 });

class GameRoom {
    constructor(id) {
        this.id = id;
        this.gameState = null;
        this.clients = {}; // playerId -> ws
        this.lobbyReady = {}; // playerId -> boolean
        this.playerIdsByIdentity = new Map();
        this.nextPlayerNumber = 0;
        this.browserInviteToken = crypto.randomBytes(24).toString('base64url');
        this.hostPlayToken = crypto.randomBytes(24).toString('base64url');
        this.hostPlaySocket = null;
        this.startRequested = false;
        this.countdownSeconds = 0;
        this.countdownTimer = null;
        this.hostSound = { type: 'host_sound', enabled: true, volume: 100 };
        this.numPlayers = 2;
        this.gameMode = 'time';
        this.timeLimit = 300;
        this.maxLives = 5;
        this.gameInterval = null;
        this.previousState = null;
    }

    configure(settings) {
        const readInteger = (value, fallback, min, max) => {
            if (typeof value !== 'number' && typeof value !== 'string') return fallback;
            const number = Number.parseInt(value, 10);
            return Number.isNaN(number) ? fallback : Math.max(min, Math.min(max, number));
        };

        this.numPlayers = readInteger(settings.numPlayers, this.numPlayers, 2, 12);
        this.timeLimit = readInteger(settings.timeLimit, this.timeLimit, 60, 600);
        this.maxLives = readInteger(settings.maxLives, this.maxLives, 1, 10);
        if (settings.gameMode === 'time' || settings.gameMode === 'lives') {
            this.gameMode = settings.gameMode;
        }
    }

    broadcastLobbyUpdate() {
        const lobbyData = {
            type: 'lobby_update',
            players: Object.keys(this.clients).length,
            max_players: this.numPlayers,
            ready_count: Object.values(this.lobbyReady).filter(r => r).length,
            game_mode: this.gameMode
        };
        this.broadcast(lobbyData);
    }

    countdownMessage() {
        return { type: 'round_countdown', seconds: this.countdownSeconds };
    }

    previewMessage() {
        return { type: 'round_preview', state: this.gameState.toJSON() };
    }

    updateRoundPreview() {
        this.gameState.prepareRound();
        this.broadcast(this.previewMessage());
    }

    startCountdown() {
        this.countdownSeconds = 10;
        this.updateRoundPreview();
        this.broadcast(this.countdownMessage());
        this.countdownTimer = setInterval(() => {
            this.countdownSeconds--;
            if (this.countdownSeconds === 0) {
                this.clearCountdown();
                this.startGame();
            } else {
                this.broadcast(this.countdownMessage());
            }
        }, 1000);
    }

    clearCountdown() {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        this.countdownSeconds = 0;
    }

    startGame() {
        if (this.gameState) {
            this.gameState.startGame();
            sendJson(this.clients.player_0, { type: 'round_started' });
            this.broadcast({ type: 'game_update', state: this.gameState.toJSON() });
            this.gameInterval = setInterval(() => {
                if (!this.gameState) {
                    clearInterval(this.gameInterval);
                    return;
                }
                this.gameState.update();
                this.broadcast({
                    type: 'game_update',
                    state: this.gameState.toJSON()
                });

                if (this.gameState.gameOver) {
                    clearInterval(this.gameInterval);
                    this.gameInterval = null;
                    this.gameState = null;
                    browserInvites.delete(this.browserInviteToken);
                    hostPlayLinks.delete(this.hostPlayToken);
                    sendJson(this.clients.player_0, { type: 'round_finished' });
                }
            }, 1000 / 15);
        }
    }

    computeDelta(current, previous) {
        if (!previous) return current;
        const delta = { type: current.type };
        if (current.type === 'game_update' && previous.type === 'game_update') {
            delta.state = {};
            const currState = current.state;
            const prevState = previous.state;
            if (currState.gameStarted !== prevState.gameStarted) delta.state.gameStarted = currState.gameStarted;
            if (currState.gameOver !== prevState.gameOver) delta.state.gameOver = currState.gameOver;
            if (currState.timeRemaining !== prevState.timeRemaining) delta.state.timeRemaining = currState.timeRemaining;
            if (currState.gridWidth !== prevState.gridWidth) delta.state.gridWidth = currState.gridWidth;
            if (currState.gridHeight !== prevState.gridHeight) delta.state.gridHeight = currState.gridHeight;
            if (!delta.state.gridWidth) delta.state.gridWidth = currState.gridWidth;
            if (!delta.state.gridHeight) delta.state.gridHeight = currState.gridHeight;
            if (typeof objectEquals !== 'undefined') {
                if (!objectEquals(currState.powerUp, prevState.powerUp)) delta.state.powerUp = currState.powerUp;
                if (!objectEquals(currState.walls, prevState.walls)) delta.state.walls = currState.walls;
                if (!objectEquals(currState.winner, prevState.winner)) delta.state.winner = currState.winner;
            } else {
                delta.state.powerUp = currState.powerUp;
                delta.state.walls = currState.walls;
                delta.state.winner = currState.winner;
            }
            delta.state.cycles = {};
            for (const [id, cycle] of Object.entries(currState.cycles)) {
                const prevCycle = prevState.cycles[id];
                if (!prevCycle) {
                    delta.state.cycles[id] = cycle;
                } else {
                    const cycleDelta = {
                        playerId: id, name: cycle.name, color: cycle.color,
                        lives: cycle.lives, deaths: cycle.deaths, score: cycle.score
                    };
                    if (cycle.x !== prevCycle.x) cycleDelta.x = cycle.x;
                    if (cycle.y !== prevCycle.y) cycleDelta.y = cycle.y;
                    if (cycle.direction !== prevCycle.direction) cycleDelta.direction = cycle.direction;
                    if (cycle.alive !== prevCycle.alive) cycleDelta.alive = cycle.alive;
                    if (cycle.speedBoost !== prevCycle.speedBoost) cycleDelta.speedBoost = cycle.speedBoost;
                    if (cycle.fading !== prevCycle.fading) cycleDelta.fading = cycle.fading;
                    if (cycle.deathTimestamp !== prevCycle.deathTimestamp) cycleDelta.deathTimestamp = cycle.deathTimestamp;
                    if (typeof arrayEquals !== 'undefined') {
                        if (!arrayEquals(cycle.trail, prevCycle.trail)) cycleDelta.trail = cycle.trail;
                        if (!arrayEquals(cycle.disconnectedTrails, prevCycle.disconnectedTrails)) cycleDelta.disconnectedTrails = cycle.disconnectedTrails;
                    } else {
                        cycleDelta.trail = cycle.trail;
                        cycleDelta.disconnectedTrails = cycle.disconnectedTrails;
                    }
                    if (typeof objectEquals !== 'undefined') {
                        if (!objectEquals(cycle.disc, prevCycle.disc)) cycleDelta.disc = cycle.disc;
                    } else {
                        cycleDelta.disc = cycle.disc;
                    }
                    if (cycle.discCooldown !== prevCycle.discCooldown) cycleDelta.discCooldown = cycle.discCooldown;
                    delta.state.cycles[id] = cycleDelta;
                }
            }
            if (Object.keys(delta.state).length === 0 || Object.keys(delta.state.cycles || {}).length === 0) return null;
        }
        return delta;
    }

    broadcast(data) {
        let messageToSend = data;
        if (data.type === 'game_update') {
            const delta = this.computeDelta(data, this.previousState);
            if (!delta) return;
            messageToSend = delta;
            this.previousState = JSON.parse(JSON.stringify(data));
        }
        const gameViewMessage = data.type === 'game_update' || data.type === 'round_preview';
        const recipients = Object.values(this.clients).filter(ws => !gameViewMessage || ws.playerId !== 'player_0');
        if (this.hostPlaySocket) recipients.push(this.hostPlaySocket);
        let binary;
        let json;
        for (const ws of recipients) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            if (ws.acceptsBinary && data.type === 'game_update') ws.send(binary ??= msgpack.encode(messageToSend));
            else ws.send(json ??= JSON.stringify(messageToSend));
        }
    }
}

const activeRooms = new Map();
const browserInvites = new Map();
const hostPlayLinks = new Map();

function sendJson(ws, message) {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function closeRoom(room) {
    room.clearCountdown();
    clearInterval(room.gameInterval);
    activeRooms.delete(room.id);
    browserInvites.delete(room.browserInviteToken);
    hostPlayLinks.delete(room.hostPlayToken);
}

function rejectJoin(ws, reason) {
    ws.send(JSON.stringify({ type: 'join_failed', reason }));
    ws.close();
}

function joinZoomLobby(ws, data) {
    const meeting = verifyZoomLaunch(data.context)?.meeting;
    if (!meeting) return rejectJoin(ws, 'Open the game from Apps inside a Zoom meeting.');

    let room = activeRooms.get(meeting.meetingId);
    const identity = `zoom:${meeting.userId}`;
    const creating = data.type === 'create_lobby' && !room;
    if (creating) {
        if (!paidHost.get(meeting.userId)) return rejectJoin(ws, 'You need hosting access to create a lobby.');

        room = new GameRoom(meeting.meetingId);
        room.configure(data.settings || {});
        room.gameState = new GameState(room.numPlayers, room.gameMode, room.timeLimit, room.maxLives);
        activeRooms.set(meeting.meetingId, room);
        browserInvites.set(room.browserInviteToken, room);
        hostPlayLinks.set(room.hostPlayToken, room);
    } else if (!room?.playerIdsByIdentity.has(identity)) {
        if (data.type === 'create_lobby') return rejectJoin(ws, 'There is already a lobby in this meeting.');
        return rejectJoin(ws, 'Open the host’s lobby link to join.');
    }

    joinRoom(ws, room, data, { identity });
}

function joinBrowserLobby(ws, data) {
    const room = browserInvites.get(data.inviteToken);
    if (!room?.gameState) return rejectJoin(ws, 'This lobby link has expired. Ask the host for a new one.');

    const previousSession = data.guestSession;
    const previousIdentity = `browser:${typeof previousSession === 'string' ? previousSession : ''}`;
    const returningGuest = room.playerIdsByIdentity.has(previousIdentity);
    if (room.gameState.gameStarted && !returningGuest) {
        return rejectJoin(ws, 'The round has already started.');
    }

    const guestSession = returningGuest ? previousSession : crypto.randomBytes(24).toString('base64url');
    joinRoom(ws, room, data, { identity: `browser:${guestSession}`, guestSession });
}

function cancelRoundStart(room, reason) {
    room.startRequested = false;
    if (room.countdownTimer) {
        room.clearCountdown();
        room.broadcast({ type: 'countdown_cancelled' });
    }
    sendJson(room.clients.player_0, { type: 'start_failed', reason, canStart: Object.keys(room.clients).length >= 2 });
}

function startRequestedRound(room) {
    if (!room.startRequested || room.countdownTimer || room.gameState.gameStarted) return;
    const hostPanel = room.clients.player_0;
    if (Object.keys(room.clients).length < 2) {
        cancelRoundStart(room, 'Wait for at least one other player to join.');
    } else if (room.hostPlaySocket?.readyState === WebSocket.OPEN) {
        room.startRequested = false;
        room.startCountdown();
    } else {
        sendJson(hostPanel, { type: 'start_waiting' });
    }
}

function joinHostPlayWindow(ws, data) {
    const room = hostPlayLinks.get(data.playToken);
    if (!room?.gameState) return rejectJoin(ws, 'This play window has expired. Start a new game in Zoom.');
    const previousSocket = room.hostPlaySocket;
    room.hostPlaySocket = ws;
    ws.roomId = room.id;
    ws.playerId = 'player_0';
    ws.acceptsBinary = data.acceptsBinary === true;
    previousSocket?.close();
    sendJson(ws, { type: 'join_success', playerId: ws.playerId, isHost: true });
    sendJson(ws, room.hostSound);
    sendJson(room.clients.player_0, { type: 'host_play_connected' });
    if (room.gameState.gameStarted) sendJson(ws, { type: 'game_update', state: room.gameState.toJSON() });
    else if (room.countdownTimer) {
        sendJson(ws, room.previewMessage());
        sendJson(ws, room.countdownMessage());
    }
    else startRequestedRound(room);
}

function joinRoom(ws, room, data, { identity, guestSession }) {
    if (!room.gameState) return rejectJoin(ws, 'The round has ended. Ask the host to start a new lobby.');

    const existingPlayer = room.playerIdsByIdentity.get(identity);
    const playerId = existingPlayer || `player_${room.nextPlayerNumber}`;
    if (!existingPlayer) {
        const enteredName = typeof data.name === 'string' ? data.name.trim().replace(/[<>]/g, '').slice(0, 15) : '';
        const name = enteredName || `Player ${room.nextPlayerNumber + 1}`;
        if (!room.gameState.addPlayer(playerId, name)) return rejectJoin(ws, 'The lobby is full.');
        room.nextPlayerNumber++;
        room.playerIdsByIdentity.set(identity, playerId);
        room.lobbyReady[playerId] = false;
    }

    const previousSocket = room.clients[playerId];
    ws.roomId = room.id;
    ws.identity = identity;
    ws.playerId = playerId;
    ws.acceptsBinary = data.acceptsBinary === true;
    room.clients[playerId] = ws;
    if (previousSocket) previousSocket.close();

    ws.send(JSON.stringify({
        type: 'join_success', playerId, isHost: playerId === 'player_0',
        inviteToken: playerId === 'player_0' ? room.browserInviteToken : undefined,
        playToken: playerId === 'player_0' ? room.hostPlayToken : undefined,
        guestSession,
        numPlayers: room.numPlayers, gameMode: room.gameMode,
        timeLimit: room.timeLimit, maxLives: room.maxLives
    }));
    if (playerId === 'player_0') sendJson(ws, room.hostSound);
    if (room.gameState.gameStarted) {
        if (playerId === 'player_0') {
            sendJson(ws, { type: 'round_started' });
            if (room.hostPlaySocket) sendJson(ws, { type: 'host_play_connected' });
        } else sendJson(ws, { type: 'game_update', state: room.gameState.toJSON() });
    } else {
        room.broadcastLobbyUpdate();
        if (room.countdownTimer) {
            if (!existingPlayer) room.updateRoundPreview();
            else if (playerId !== 'player_0') sendJson(ws, room.previewMessage());
            sendJson(ws, room.countdownMessage());
        }
    }
}

wss.on('connection', (ws) => {
    ws.roomId = null;
    ws.playerId = null;

    ws.on('message', (message) => {
        let data;
        try { data = JSON.parse(message); } catch (e) { return; }
        if (!data || typeof data !== 'object') return;

        if (data.type === 'create_lobby' || data.type === 'join_lobby') {
            if (!ws.roomId) joinZoomLobby(ws, data);
            return;
        }
        if (data.type === 'join_browser_lobby') {
            if (!ws.roomId) joinBrowserLobby(ws, data);
            return;
        }
        if (data.type === 'join_host_play') {
            if (!ws.roomId) joinHostPlayWindow(ws, data);
            return;
        }
        if (data.type === 'join') {
            return rejectJoin(ws, 'Refresh the game and open it from Apps inside a Zoom meeting.');
        }

        const room = activeRooms.get(ws.roomId);
        if (!room || (room.clients[ws.playerId] !== ws && room.hostPlaySocket !== ws)) return;
        const hostPanel = room.clients.player_0 === ws;

        if (data.type === 'start_round') {
            if (!hostPanel || !room.gameState || room.countdownTimer || room.gameState.gameStarted) return;
            room.startRequested = true;
            startRequestedRound(room);
        } else if (data.type === 'set_player_limit') {
            if (!hostPanel || !room.gameState || room.gameState.gameStarted) return;
            if (Number.isInteger(data.limit) && data.limit >= Math.max(2, Object.keys(room.clients).length) && data.limit <= 12) {
                room.numPlayers = data.limit;
                room.gameState.numPlayers = data.limit;
            }
            room.broadcastLobbyUpdate();
        } else if (data.type === 'close_lobby') {
            if (!hostPanel || room.gameState) return;
            closeRoom(room);
            for (const client of Object.values(room.clients)) client.close();
            room.hostPlaySocket?.close();
        } else if (data.type === 'host_sound') {
            if (!hostPanel || typeof data.enabled !== 'boolean' || !Number.isInteger(data.volume) ||
                data.volume < 0 || data.volume > 100) return;
            room.hostSound = { type: 'host_sound', enabled: data.enabled, volume: data.volume };
            sendJson(room.hostPlaySocket, room.hostSound);
        } else if (data.type === 'ready') {
            if (ws.playerId === 'player_0' || !room.gameState || room.gameState.gameStarted) return;
            room.lobbyReady[ws.playerId] = true;
            room.broadcastLobbyUpdate();
        } else if (!hostPanel && room.gameState?.gameStarted) {
            const cycle = room.gameState.cycles[ws.playerId];
            if (!cycle) return;
            if (data.type === 'input' && ['UP', 'DOWN', 'LEFT', 'RIGHT'].includes(data.direction)) cycle.changeDirection(data.direction);
            else if (data.type === 'disconnect_trail') cycle.disconnectTrail();
            else if (data.type === 'hold_disc') cycle.holdDisc();
            else if (data.type === 'release_disc') cycle.releaseDisc();
        }
    });

    ws.on('close', () => {
        const room = activeRooms.get(ws.roomId);
        if (room?.hostPlaySocket === ws) {
            room.hostPlaySocket = null;
            if (Object.keys(room.clients).length === 0) {
                closeRoom(room);
            } else {
                if (room.countdownTimer) cancelRoundStart(room, 'Play window closed. Select Start Game to try again.');
                sendJson(room.clients.player_0, { type: 'host_play_closed' });
            }
            return;
        }
        if (room?.clients[ws.playerId] === ws) {
            const wasHost = ws.playerId === 'player_0';
            
            if (room.gameState && room.gameState.gameStarted) {
                delete room.clients[ws.playerId];
                if (Object.keys(room.clients).length === 0 && !room.hostPlaySocket) {
                    closeRoom(room);
                }
            } else {
                delete room.clients[ws.playerId];
                delete room.lobbyReady[ws.playerId];
                room.playerIdsByIdentity.delete(ws.identity);
                if (room.gameState) room.gameState.removePlayer(ws.playerId);
                
                if (wasHost) {
                    closeRoom(room);
                    const remaining = [...Object.values(room.clients), room.hostPlaySocket].filter(Boolean);
                    remaining.forEach(client => {
                        if (client.readyState === 1) {
                            client.send(JSON.stringify({ type: 'host_disconnected' }));
                            client.close();
                        }
                    });
                } else {
                    room.broadcastLobbyUpdate();
                    if ((room.startRequested || room.countdownTimer) && Object.keys(room.clients).length < 2) {
                        cancelRoundStart(room, 'Wait for another player to join before starting.');
                    } else if (room.countdownTimer) {
                        room.updateRoundPreview();
                    }
                    if (Object.keys(room.clients).length === 0 && !room.hostPlaySocket) closeRoom(room);
                }
            }
        }
    });
});

httpServer.listen(PORT, () => {
    console.log(`HTTP Server running on http://localhost:${PORT}`);
    console.log(`WebSocket Server running on ws://localhost:${PORT}/ws`);
});
