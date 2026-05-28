const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));
app.use(express.json());

const USERS_FILE = path.join(__dirname, 'users.json');
let users = {};
if (fs.existsSync(USERS_FILE)) {
    users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
}

function saveUsers() {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

// Активные сессии (username -> socket.id)
const activeSessions = new Map();

// Очистка "мертвых" сессий (каждые 5 секунд)
setInterval(() => {
    for (let [username, socketId] of activeSessions.entries()) {
        const socket = io.sockets.sockets.get(socketId);
        if (!socket || !socket.connected) {
            console.log(`🧹 Очистка мертвой сессии: ${username}`);
            activeSessions.delete(username);
        }
    }
}, 5000);

// API регистрации
app.post('/api/register', async (req, res) => {
    const { username, password } = req.body;
    
    if (!username || !password) {
        return res.json({ success: false, error: 'Введите имя и пароль' });
    }
    
    if (users[username]) {
        return res.json({ success: false, error: 'Игрок с таким именем уже существует' });
    }
    
    if (username.length < 3) {
        return res.json({ success: false, error: 'Имя должно быть не менее 3 символов' });
    }
    
    if (password.length < 3) {
        return res.json({ success: false, error: 'Пароль должен быть не менее 3 символов' });
    }
    
    const hashedPassword = await bcrypt.hash(password, 10);
    
    users[username] = {
        username: username,
        password: hashedPassword,
        balance: 1000,
        totalGames: 0,
        wins: 0
    };
    
    saveUsers();
    res.json({ success: true, balance: users[username].balance });
});

// API входа (с проверкой на активные сессии)
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    
    if (!users[username]) {
        return res.json({ success: false, error: 'Игрок не найден' });
    }
    
    // Проверяем, есть ли активная сессия с живым сокетом
    const existingSocketId = activeSessions.get(username);
    if (existingSocketId) {
        const existingSocket = io.sockets.sockets.get(existingSocketId);
        if (existingSocket && existingSocket.connected) {
            return res.json({ success: false, error: 'Этот аккаунт уже используется в другой вкладке или браузере! Закройте другую вкладку.' });
        } else {
            // Если сокет мертвый, удаляем сессию
            activeSessions.delete(username);
        }
    }
    
    const valid = await bcrypt.compare(password, users[username].password);
    
    if (!valid) {
        return res.json({ success: false, error: 'Неверный пароль' });
    }
    
    res.json({ 
        success: true, 
        balance: users[username].balance,
        totalGames: users[username].totalGames,
        wins: users[username].wins
    });
});

// API получения данных пользователя
app.post('/api/getUser', async (req, res) => {
    const { username } = req.body;
    
    if (!users[username]) {
        return res.json({ success: false, error: 'Игрок не найден' });
    }
    
    res.json({ 
        success: true, 
        balance: users[username].balance,
        totalGames: users[username].totalGames,
        wins: users[username].wins
    });
});

// API пополнения баланса
app.post('/api/recharge', async (req, res) => {
    const { username } = req.body;
    
    if (!users[username]) {
        return res.json({ success: false, error: 'Игрок не найден' });
    }
    
    if (users[username].balance < 100) {
        users[username].balance = 1000;
        saveUsers();
        return res.json({ success: true, balance: users[username].balance, message: 'Баланс восстановлен до 1000!' });
    } else {
        return res.json({ success: false, message: 'У вас ещё есть деньги! Продолжайте игру.' });
    }
});

// Игровые комнаты
const rooms = new Map();

class PokerGame {
    constructor(roomId) {
        this.roomId = roomId;
        this.players = new Map();
        this.communityCards = [];
        this.pot = 0;
        this.currentBet = 0;
        this.currentTurn = null;
        this.phase = 'waiting';
        this.deck = [];
        this.minBet = 10;
        this.dealerIndex = 0;
        this.playerOrder = [];
        this.gameEnded = false;
    }

    initDeck() {
        const suits = ['♥', '♦', '♣', '♠'];
        const values = [2, 3, 4, 5, 6, 7, 8, 9, 10, 'J', 'Q', 'K', 'A'];
        let deck = [];
        for (let suit of suits) {
            for (let value of values) {
                deck.push({ value, suit, points: this.getPoints(value) });
            }
        }
        for (let i = deck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        return deck;
    }

    getPoints(value) {
        if (value === 'J') return 11;
        if (value === 'Q') return 12;
        if (value === 'K') return 13;
        if (value === 'A') return 14;
        return value;
    }

    startGame() {
        if (this.players.size < 2) return false;
        
        this.phase = 'preflop';
        this.pot = 0;
        this.currentBet = 0;
        this.communityCards = [];
        this.deck = this.initDeck();
        this.gameEnded = false;
        
        this.playerOrder = Array.from(this.players.keys());
        
        for (let [id, player] of this.players) {
            player.cards = [];
            player.bet = 0;
            player.folded = false;
            player.currentBet = 0;
        }
        
        for (let i = 0; i < 2; i++) {
            for (let [id, player] of this.players) {
                player.cards.push(this.deck.pop());
            }
        }
        
        this.currentTurn = this.playerOrder[(this.dealerIndex + 1) % this.playerOrder.length];
        
        const smallBlind = this.playerOrder[(this.dealerIndex + 1) % this.playerOrder.length];
        const bigBlind = this.playerOrder[(this.dealerIndex + 2) % this.playerOrder.length];
        
        this.makeBet(smallBlind, this.minBet / 2);
        this.makeBet(bigBlind, this.minBet);
        this.currentBet = this.minBet;
        
        return true;
    }

    makeBet(playerId, amount) {
        const player = this.players.get(playerId);
        if (player && player.chips >= amount) {
            player.chips -= amount;
            player.bet += amount;
            this.pot += amount;
            player.currentBet = player.bet;
            return true;
        }
        return false;
    }

    playerAction(playerId, action, amount = 0) {
        if (this.currentTurn !== playerId) return false;
        
        const player = this.players.get(playerId);
        if (!player || player.folded) return false;
        
        if (player.chips < this.minBet && action !== 'fold') {
            return false;
        }
        
        switch(action) {
            case 'fold':
                player.folded = true;
                this.nextTurn();
                return true;
            case 'call':
                const callAmount = this.currentBet - player.bet;
                if (callAmount === 0) {
                    this.nextTurn();
                    return true;
                }
                if (player.chips >= callAmount && this.makeBet(playerId, callAmount)) {
                    this.nextTurn();
                    return true;
                }
                return false;
            case 'raise':
                const raiseAmount = amount;
                if (raiseAmount <= 0 || raiseAmount > player.chips) return false;
                const totalBet = player.bet + raiseAmount;
                if (totalBet <= this.currentBet) return false;
                if (this.makeBet(playerId, raiseAmount)) {
                    this.currentBet = player.bet;
                    this.nextTurn();
                    return true;
                }
                return false;
            case 'check':
                if (player.bet === this.currentBet) {
                    this.nextTurn();
                    return true;
                }
                return false;
        }
        return false;
    }

    nextTurn() {
        const activePlayers = Array.from(this.players.entries()).filter(([id, p]) => !p.folded && p.chips >= this.minBet);
        
        if (activePlayers.length === 1) {
            this.endGame(activePlayers[0][0]);
            return;
        }
        
        if (activePlayers.length === 0) {
            this.phase = 'ended';
            this.gameEnded = true;
            this.broadcastGameState();
            return;
        }
        
        let allBetsEqual = true;
        for (let [id, player] of this.players) {
            if (!player.folded && player.bet !== this.currentBet && player.chips >= this.minBet) {
                allBetsEqual = false;
                break;
            }
        }
        
        if (allBetsEqual) {
            this.nextPhase();
            return;
        }
        
        let currentIndex = this.playerOrder.indexOf(this.currentTurn);
        for (let i = 1; i <= this.playerOrder.length; i++) {
            let nextIndex = (currentIndex + i) % this.playerOrder.length;
            let nextPlayer = this.players.get(this.playerOrder[nextIndex]);
            if (nextPlayer && !nextPlayer.folded && nextPlayer.chips >= this.minBet) {
                this.currentTurn = this.playerOrder[nextIndex];
                this.broadcastGameState();
                return;
            }
        }
    }

    nextPhase() {
        for (let [id, player] of this.players) {
            player.bet = 0;
        }
        this.currentBet = 0;
        
        switch(this.phase) {
            case 'preflop':
                this.phase = 'flop';
                this.communityCards.push(this.deck.pop());
                this.communityCards.push(this.deck.pop());
                this.communityCards.push(this.deck.pop());
                break;
            case 'flop':
                this.phase = 'turn';
                this.communityCards.push(this.deck.pop());
                break;
            case 'turn':
                this.phase = 'river';
                this.communityCards.push(this.deck.pop());
                break;
            case 'river':
                this.phase = 'showdown';
                this.showdown();
                return;
        }
        
        for (let id of this.playerOrder) {
            let player = this.players.get(id);
            if (player && !player.folded && player.chips >= this.minBet) {
                this.currentTurn = id;
                break;
            }
        }
        this.broadcastGameState();
    }

    showdown() {
        let bestScore = -1;
        let winner = null;
        
        for (let [id, player] of this.players) {
            if (!player.folded && player.chips >= this.minBet) {
                const score = this.evaluateHand(player.cards, this.communityCards);
                if (score > bestScore) {
                    bestScore = score;
                    winner = id;
                }
            }
        }
        
        if (winner) {
            this.endGame(winner);
        } else {
            this.phase = 'ended';
            this.gameEnded = true;
            this.broadcastGameState();
        }
    }

    evaluateHand(cards, communityCards) {
        const allCards = [...cards, ...communityCards];
        
        // Получаем все возможные комбинации по 5 карт из 7
        const combinations = this.getAllCombinations(allCards, 5);
        
        let bestRank = -1;
        let bestScore = -1;
        
        for (const combo of combinations) {
            const { rank, score } = this.getHandRank(combo);
            if (rank > bestRank || (rank === bestRank && score > bestScore)) {
                bestRank = rank;
                bestScore = score;
            }
        }
        
        // Возвращаем число, где старшие разряды = ранг комбинации, младшие = очки
        return bestRank * 1000000 + bestScore;
    }
    
    // Получение всех комбинаций C(n, k)
    getAllCombinations(arr, k) {
        const result = [];
        const combine = (start, current) => {
            if (current.length === k) {
                result.push([...current]);
                return;
            }
            for (let i = start; i < arr.length; i++) {
                current.push(arr[i]);
                combine(i + 1, current);
                current.pop();
            }
        };
        combine(0, []);
        return result;
    }
    
    // Определение ранга комбинации и очков для сравнения
    getHandRank(cards) {
        // Сортируем карты по рангу (по убыванию)
        const sorted = [...cards].sort((a, b) => b.points - a.points);
        const values = sorted.map(c => c.points);
        const suits = sorted.map(c => c.suit);
        
        // Проверяем флеш (все карты одной масти)
        const isFlush = suits.every(s => s === suits[0]);
        
        // Проверяем стрит (последовательность)
        let isStraight = true;
        for (let i = 0; i < values.length - 1; i++) {
            if (values[i] - values[i + 1] !== 1) {
                isStraight = false;
                break;
            }
        }
        // Особый случай: A,2,3,4,5
        if (!isStraight && values[0] === 14 && values[1] === 5 && values[2] === 4 && values[3] === 3 && values[4] === 2) {
            isStraight = true;
            // Меняем порядок: 5,4,3,2,A -> A=14 становится 1 для правильного сравнения
            values.unshift(values.pop());
        }
        
        // Роял-флеш (10, J, Q, K, A одной масти)
        if (isFlush && isStraight && values[0] === 14 && values[4] === 10) {
            return { rank: 10, score: 0 }; // Роял-флеш
        }
        
        // Стрит-флеш
        if (isFlush && isStraight) {
            return { rank: 9, score: values[0] };
        }
        
        // Каре (4 одинаковые карты)
        let rankCounts = {};
        values.forEach(v => rankCounts[v] = (rankCounts[v] || 0) + 1);
        const counts = Object.values(rankCounts);
        const ranks = Object.keys(rankCounts).map(Number);
        
        if (counts.includes(4)) {
            const fourRank = ranks.find(r => rankCounts[r] === 4);
            const kicker = ranks.find(r => rankCounts[r] === 1);
            return { rank: 8, score: fourRank * 100 + kicker };
        }
        
        // Фулл-хаус (3 + 2)
        if (counts.includes(3) && counts.includes(2)) {
            const threeRank = ranks.find(r => rankCounts[r] === 3);
            const pairRank = ranks.find(r => rankCounts[r] === 2);
            return { rank: 7, score: threeRank * 100 + pairRank };
        }
        
        // Флеш
        if (isFlush) {
            let score = 0;
            for (let i = 0; i < values.length; i++) {
                score = score * 100 + values[i];
            }
            return { rank: 6, score: score };
        }
        
        // Стрит
        if (isStraight) {
            return { rank: 5, score: values[0] };
        }
        
        // Сет (3 одинаковые)
        if (counts.includes(3)) {
            const threeRank = ranks.find(r => rankCounts[r] === 3);
            const kickers = ranks.filter(r => rankCounts[r] !== 3).sort((a,b) => b - a);
            let score = threeRank * 10000 + (kickers[0] || 0) * 100 + (kickers[1] || 0);
            return { rank: 4, score: score };
        }
        
        // Две пары
        const pairs = ranks.filter(r => rankCounts[r] === 2).sort((a,b) => b - a);
        if (pairs.length === 2) {
            const kicker = ranks.find(r => rankCounts[r] === 1);
            return { rank: 3, score: pairs[0] * 10000 + pairs[1] * 100 + (kicker || 0) };
        }
        
        // Одна пара
        if (pairs.length === 1) {
            const kickers = ranks.filter(r => rankCounts[r] !== 2).sort((a,b) => b - a);
            let score = pairs[0] * 1000000;
            for (let i = 0; i < kickers.length; i++) {
                score += kickers[i] * Math.pow(100, 2 - i);
            }
            return { rank: 2, score: score };
        }
        
        // Старшая карта
        let score = 0;
        for (let i = 0; i < values.length; i++) {
            score = score * 100 + values[i];
        }
        return { rank: 1, score: score };
    }

    endGame(winnerId) {
        const winner = this.players.get(winnerId);
        if (winner) {
            winner.chips += this.pot;
            this.phase = 'ended';
            this.gameEnded = true;
            
            if (users[winner.username]) {
                users[winner.username].balance = winner.chips;
                users[winner.username].totalGames++;
                users[winner.username].wins++;
                saveUsers();
            }
            
            for (let [id, player] of this.players) {
                if (id !== winnerId && users[player.username]) {
                    users[player.username].balance = player.chips;
                    saveUsers();
                }
            }
            
            for (let [id] of this.players) {
                io.to(id).emit('gameEnded', {
                    winner: winnerId === id ? 'Вы' : winner.username,
                    winnerId: winnerId,
                    pot: this.pot,
                    newBalances: Array.from(this.players.entries()).map(([pid, p]) => ({
                        username: p.username,
                        balance: p.chips
                    }))
                });
            }
        }
    }
    
    restartGame() {
        if (this.players.size >= 2) {
            this.dealerIndex = (this.dealerIndex + 1) % this.playerOrder.length;
            this.startGame();
            this.broadcastGameState();
            return true;
        }
        return false;
    }
    
    isPlayerInGame(username) {
        for (let [id, player] of this.players) {
            if (player.username === username) {
                return true;
            }
        }
        return false;
    }

    broadcastGameState() {
        for (let [id, player] of this.players) {
            const privateState = {
                phase: this.phase,
                pot: this.pot,
                currentBet: this.currentBet,
                currentTurn: this.currentTurn,
                communityCards: this.communityCards,
                gameEnded: this.gameEnded,
                players: Array.from(this.players.entries()).map(([pid, p]) => ({
                    id: pid,
                    name: p.username,
                    chips: p.chips,
                    bet: p.bet,
                    folded: p.folded,
                    isCurrent: pid === this.currentTurn,
                    cards: pid === id ? p.cards : null,
                    isMe: pid === id
                })),
                myCards: player.cards,
                myChips: player.chips,
                myBet: player.bet
            };
            io.to(id).emit('gameState', privateState);
        }
    }
}

io.on('connection', (socket) => {
    console.log(`✅ Игрок подключился: ${socket.id}`);
    
    let currentRoom = null;
    let currentUsername = null;
    
    socket.on('auth', (data) => {
        const { username } = data;
        
        if (!users[username]) {
            socket.emit('auth_error', 'Пользователь не найден');
            return;
        }
        
        // Проверяем, есть ли активная сессия с этим пользователем
        const existingSocketId = activeSessions.get(username);
        if (existingSocketId && existingSocketId !== socket.id) {
            const existingSocket = io.sockets.sockets.get(existingSocketId);
            if (existingSocket && existingSocket.connected) {
                socket.emit('auth_error', 'Этот аккаунт уже используется в другой вкладке!');
                return;
            } else {
                activeSessions.delete(username);
            }
        }
        
        currentUsername = username;
        activeSessions.set(username, socket.id);
        
        socket.emit('auth_success', { 
            username, 
            balance: users[username].balance,
            totalGames: users[username].totalGames,
            wins: users[username].wins
        });
    });
    
    socket.on('createRoom', (data) => {
        if (!currentUsername) return;
        
        if (users[currentUsername].balance < 10) {
            socket.emit('error', 'У вас недостаточно денег для игры! Пополните баланс.');
            return;
        }
        
        const roomId = data.roomId || `room_${Date.now()}`;
        
        if (!rooms.has(roomId)) {
            rooms.set(roomId, new PokerGame(roomId));
        }
        
        const game = rooms.get(roomId);
        
        if (game.isPlayerInGame(currentUsername)) {
            socket.emit('error', 'Вы уже в игре в этой комнате!');
            return;
        }
        
        if (game.players.size >= 4) {
            socket.emit('error', 'Комната полна');
            return;
        }
        
        game.players.set(socket.id, {
            username: currentUsername,
            chips: Math.max(users[currentUsername].balance, 100),
            bet: 0,
            cards: [],
            folded: false,
            currentBet: 0,
            socketId: socket.id
        });
        
        currentRoom = roomId;
        socket.join(roomId);
        
        socket.emit('roomJoined', { roomId, playerId: socket.id });
        
        if (game.players.size >= 2 && game.phase === 'waiting') {
            game.startGame();
        }
        
        game.broadcastGameState();
    });
    
    socket.on('joinRoom', (data) => {
        if (!currentUsername) return;
        
        if (users[currentUsername].balance < 10) {
            socket.emit('error', 'У вас недостаточно денег для игры! Пополните баланс.');
            return;
        }
        
        const roomId = data.roomId;
        
        if (!rooms.has(roomId)) {
            socket.emit('error', 'Комната не найдена');
            return;
        }
        
        const game = rooms.get(roomId);
        
        if (game.isPlayerInGame(currentUsername)) {
            socket.emit('error', 'Вы уже в игре в этой комнате! Нельзя играть самим с собой');
            return;
        }
        
        if (game.players.size >= 4) {
            socket.emit('error', 'Комната полна');
            return;
        }
        
        game.players.set(socket.id, {
            username: currentUsername,
            chips: Math.max(users[currentUsername].balance, 100),
            bet: 0,
            cards: [],
            folded: false,
            currentBet: 0,
            socketId: socket.id
        });
        
        currentRoom = roomId;
        socket.join(roomId);
        
        socket.emit('roomJoined', { roomId, playerId: socket.id });
        
        if (game.players.size >= 2 && game.phase === 'waiting') {
            game.startGame();
        }
        
        game.broadcastGameState();
    });
    
    socket.on('restartGame', () => {
        if (currentRoom && rooms.has(currentRoom)) {
            const game = rooms.get(currentRoom);
            if (game.restartGame()) {
                io.to(currentRoom).emit('gameRestarted');
            }
        }
    });
    
    socket.on('playerAction', (data) => {
        if (!currentRoom) return;
        const game = rooms.get(currentRoom);
        if (game) {
            game.playerAction(socket.id, data.action, data.amount);
            game.broadcastGameState();
        }
    });
    
    socket.on('chatMessage', (data) => {
        if (!currentRoom || !currentUsername) return;
        io.to(currentRoom).emit('chatMessage', {
            playerName: currentUsername,
            message: data.message,
            timestamp: new Date().toLocaleTimeString()
        });
    });
    
    socket.on('leaveRoom', () => {
        if (currentRoom && rooms.has(currentRoom)) {
            const game = rooms.get(currentRoom);
            game.players.delete(socket.id);
            socket.leave(currentRoom);
            currentRoom = null;
            socket.emit('leftRoom');
            
            if (game.players.size === 0) {
                rooms.delete(currentRoom);
            } else {
                game.broadcastGameState();
            }
        }
    });
    
    socket.on('disconnect', () => {
        console.log(`❌ Игрок отключился: ${currentUsername || socket.id}`);
        
        // Удаляем сессию при отключении
        if (currentUsername) {
            activeSessions.delete(currentUsername);
        }
        
        if (currentRoom && rooms.has(currentRoom)) {
            const game = rooms.get(currentRoom);
            game.players.delete(socket.id);
            if (game.players.size === 0) {
                rooms.delete(currentRoom);
            } else {
                game.broadcastGameState();
            }
        }
    });
});

const PORT = 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log('\n🎲 ========== ПОКЕР СЕРВЕР ЗАПУЩЕН ==========');
    console.log(`📡 Локальный доступ: http://127.0.0.1:${PORT}`);
    console.log('============================================\n');
});