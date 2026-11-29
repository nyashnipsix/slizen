const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

// Импорт парсера (нужно будет установить ws)
const SiqParser = require('./parser');

/**
 * Основной сервер игры "Своя игра"
 */
class SIGameServer {
    constructor(options = {}) {
        this.port = options.port || 3000;
        this.host = options.host || '127.0.0.1';
        this.saveDir = options.saveDir || './save';
        
        // Состояние игры
        this.gameState = null;
        this.clients = new Map(); // WebSocket клиенты
        this.parser = null;
        this.categories = [];
        
        // Настройки таймеров
        this.timerAnswer = 30; // Таймер устного ответа
        this.timerFinal = 60;  // Таймер письменного ответа в финале
        
        // Создаем HTTP сервер
        this.httpServer = http.createServer((req, res) => {
            this._handleHttpRequest(req, res);
        });

        // Создаем WebSocket сервер
        const wss = new WebSocket.Server({ 
            server: this.httpServer,
            path: '/ws'
        });

        wss.on('connection', (ws, req) => {
            this._onConnection(ws, req);
        });

        wss.on('close', (ws) => {
            this._onClientDisconnect(ws);
        });
    }

    /**
     * Инициализация игры с загрузкой .siq файла
     */
    async init(siqPath, options = {}) {
        try {
            console.log('Загрузка .siq файла:', siqPath);
            
            // Создаем парсер и загружаем файл
            this.parser = new SiqParser(siqPath);
            await this.parser.load();
            
            // Парсим вопросы
            this.categories = this.parser.parse();
            
            console.log(`Загружено ${this.categories.length} категорий`);

            // Инициализируем состояние игры
            this.gameState = {
                players: [],
                currentCategoryIndex: 0,
                currentQuestionIndex: null,
                selectedQuestion: null,
                round: 1,
                phase: 'setup', // setup, playing, final
                timer: null,
                timerValue: this.timerAnswer,
                timerEnabled: options.timer !== undefined ? options.timer : true,
                savedQuestions: new Set(), // Уже использованные вопросы
                auctionBids: {}, // Для аукциона
                bagCatInfo: null, // Информация о "коте в мешке"
                finalRound: false,
                settings: {
                    timerAnswer: this.timerAnswer,
                    timerFinal: this.timerFinal,
                    playerNamePrefix: options.playerNamePrefix || 'Игрок'
                }
            };

            // Создаём игроков по умолчанию (можно изменить)
            this._createDefaultPlayers();

            // Сохраняем состояние игры
            this._saveGame();

            console.log('Игра инициализирована!');
            
            // Рассылаем начальное состояние всем клиентам
            this._broadcastState();

            return true;
        } catch (error) {
            console.error('Ошибка инициализации игры:', error);
            throw error;
        }
    }

    /**
     * Создание игроков по умолчанию
     */
    _createDefaultPlayers() {
        const players = [
            { id: 1, name: 'Команда 1', score: 0, eliminated: false },
            { id: 2, name: 'Команда 2', score: 0, eliminated: false }
        ];

        this.gameState.players = players;
    }

    /**
     * Обработка HTTP запросов
     */
    _handleHttpRequest(req, res) {
        if (req.url === '/host') {
            // Страница ведущего
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(this._getHostPageHTML());
        } else if (req.url.startsWith('/media/')) {
            // Медиа-файлы с поддержкой Range
            this._serveMediaFile(req, res);
        } else if (req.url === '/') {
            // Страница игрока
            const searchParams = new URLSearchParams(req.url.split('?')[1] || '');
            const playerName = searchParams.get('name') || 'Игрок';
            
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(this._getPlayerPageHTML(playerName));
        } else if (req.url === '/api/packages') {
            // API для получения списка пакетов
            this._listPackages(res);
        } else {
            res.writeHead(404);
            res.end('Not Found');
        }
    }

    /**
     * Обработка подключения WebSocket клиента
     */
    _onConnection(ws, req) {
        const url = new URL(req.url, `http://${this.host}:${this.port}`);
        
        ws.isHost = url.searchParams.get('host') === '1';
        ws.playerName = url.searchParams.get('name') || 'Игрок';

        console.log(`Подключен клиент: ${ws.isHost ? 'Ведущий' : 'Игрок'} (${ws.playerName})`);

        // Обработка сообщений от клиента
        ws.on('message', (data) => {
            this._onMessage(ws, data);
        });

        // Обработка отключения
        ws.on('close', () => {
            this._onClientDisconnect(ws);
        });

        // Отправка начального состояния
        if (this.gameState) {
            this._sendStateToClient(ws);
        }
    }

    /**
     * Обработка сообщений от клиента
     */
    _onMessage(ws, data) {
        try {
            const message = JSON.parse(data);
            
            switch (message.type) {
                case 'answer': // Игрок отвечает на вопрос
                    this._handleAnswer(message);
                    break;
                    
                case 'bid': // Ставка в аукционе
                    this._handleBid(message);
                    break;
                    
                case 'pass': // Пас в аукционе
                    this._handlePass(message);
                    break;
                    
                case 'skip': // Пропуск вопроса
                    this._handleSkip(message);
                    break;
                    
                case 'confirmAnswer': // Ведущий подтверждает ответ
                    this._handleConfirmAnswer(message);
                    break;
            }
        } catch (error) {
            console.error('Ошибка обработки сообщения:', error);
        }
    }

    /**
     * Обработка ответа игрока
     */
    _handleAnswer(message) {
        const { playerId, questionId } = message;
        
        // Находим текущего отвечающего
        const currentPlayer = this.gameState.players.find(p => p.id === playerId);
        if (!currentPlayer || currentPlayer.eliminated) return;

        // Проверяем таймер
        if (this.gameState.timerValue <= 0) {
            // Время вышло - ответ неверный
            this._handleWrongAnswer(questionId, playerId);
            return;
        }

        // Уменьшаем таймер
        this.gameState.timerValue--;
        
        // Рассылаем обновление таймера всем клиентам
        this._broadcastTimer();

        if (this.gameState.timerValue <= 5) {
            // Последние 5 секунд - красным цветом
            this._broadcastTimer(true);
        }

        console.log(`Ответ от игрока ${playerId} (${currentPlayer.name})`);
    }

    /**
     * Обработка ставки в аукционе
     */
    _handleBid(message) {
        const { playerId, bidAmount } = message;
        
        // Логика аукциона...
        console.log(`Ставка от игрока ${playerId}: ${bidAmount}`);
    }

    /**
     * Обработка паса в аукционе
     */
    _handlePass(message) {
        const { playerId } = message;
        
        // Логика паса...
        console.log(`Пас от игрока ${playerId}`);
    }

    /**
     * Обработка пропуска вопроса
     */
    _handleSkip(message) {
        const { questionId, nextPlayerId } = message;
        
        // Ведущий пропустил вопрос и передал другому игроку
        console.log(`Ведущий пропустил вопрос ${questionId}, передаём игроку ${nextPlayerId}`);
    }

    /**
     * Подтверждение ответа ведущим
     */
    _handleConfirmAnswer(message) {
        const { questionId, isCorrect } = message;
        
        // Ведущий подтверждает правильность ответа
        console.log(`Ведущий подтвердил ответ на вопрос ${questionId}: ${isCorrect ? 'Верно' : 'Неверно'}`);
        
        if (isCorrect) {
            // Добавляем очки отвечающему
            const currentPlayer = this.gameState.players.find(p => p.selectedQuestion === questionId);
            if (currentPlayer) {
                currentPlayer.score += this._getQuestionPrice(questionId);
            }
        } else {
            // Списываем очки
            const currentPlayer = this.gameState.players.find(p => p.selectedQuestion === questionId);
            if (currentPlayer) {
                currentPlayer.score -= this._getQuestionPrice(questionId);
            }
        }

        // Сохраняем вопрос как использованный
        this.gameState.savedQuestions.add(questionId);

        // Рассылаем обновление состояния
        this._broadcastState();
        
        // Сохраняем игру
        this._saveGame();
    }

    /**
     * Обработка отключения клиента
     */
    _onClientDisconnect(ws) {
        const clientId = ws.isHost ? 'host' : ws.playerName;
        console.log(`Отключился клиент: ${clientId}`);
        
        this.clients.delete(clientId);
    }

    /**
     * Отправка состояния игры всем клиентам
     */
    _broadcastState() {
        const state = JSON.stringify({
            type: 'state',
            gameState: this.gameState,
            categories: this.categories
        });

        for (const ws of this.clients.values()) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(state);
            }
        }
    }

    /**
     * Отправка состояния конкретному клиенту
     */
    _sendStateToClient(ws) {
        const state = JSON.stringify({
            type: 'state',
            gameState: this.gameState,
            categories: this.categories
        });

        ws.send(state);
    }

    /**
     * Рассылка обновления таймера
     */
    _broadcastTimer(isRed = false) {
        const timerData = JSON.stringify({
            type: 'timer',
            value: this.gameState.timerValue,
            isRed: isRed
        });

        for (const ws of this.clients.values()) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(timerData);
            }
        }
    }

    /**
     * Получение цены вопроса
     */
    _getQuestionPrice(questionId) {
        // Для простоты - 100 очков за вопрос
        return 100;
    }

    /**
     * Сохранение состояния игры
     */
    _saveGame() {
        const savePath = path.join(this.saveDir, `game_${Date.now()}.json`);
        
        const saveData = {
            gameState: this.gameState,
            categories: this.categories,
            siqFile: this.parser?.siqPath || null
        };

        fs.writeFileSync(savePath, JSON.stringify(saveData, null, 2));
        console.log('Игра сохранена:', savePath);
    }

    /**
     * Загрузка сохранения игры
     */
    loadSave(savePath) {
        try {
            const saveData = JSON.parse(fs.readFileSync(savePath, 'utf8'));
            
            this.gameState = saveData.gameState;
            this.categories = saveData.categories;
            
            if (saveData.siqFile && !this.parser) {
                // Нужно загрузить .siq файл снова
                const parser = new SiqParser(saveData.siqFile);
                parser.load();
                this.parser = parser;
            }

            console.log('Игра загружена из сохранения');
            
            return true;
        } catch (error) {
            console.error('Ошибка загрузки сохранения:', error);
            return false;
        }
    }

    /**
     * Получение HTML страницы для ведущего
     */
    _getHostPageHTML() {
        return `
<!DOCTYPE html>
<html>
<head>
    <title>Своя Игра - Ведущий</title>
    <style>
        body { font-family: Arial, sans-serif; margin: 20px; background: #f5f5f5; }
        .container { max-width: 1200px; margin: 0 auto; }
        header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 20px; border-radius: 10px; margin-bottom: 20px; }
        h1 { font-size: 2em; margin-bottom: 10px; }
        .controls { display: flex; gap: 15px; margin-top: 15px; flex-wrap: wrap; }
        button { background: #667eea; color: white; border: none; padding: 12px 24px; border-radius: 8px; cursor: pointer; font-size: 1em; transition: all 0.3s ease; }
        button:hover { background: #5568d3; transform: translateY(-2px); box-shadow: 0 4px 8px rgba(0,0,0,0.2); }
        .packages-section { background: white; padding: 20px; border-radius: 10px; margin-bottom: 20px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
    </style>
</head>
<body>
    <div class="container">
        <header>
            <h1>🎮 Своя Игра - Панель ведущего</h1>
            <div class="controls">
                <button onclick="loadPackages()">Загрузить пакеты</button>
                <button onclick="showAllAnswers()">Показать все ответы</button>
                <button onclick="hideAllAnswers()" style="background: #dc3545;">Скрыть все ответы</button>
            </div>
        </header>

        <div class="packages-section">
            <h3>Доступные пакеты:</h3>
            <div id="packages-list" class="package-list"></div>
        </div>
    </div>

    <script>
        const API_URL = 'http://${this.host}:${this.port}';

        function loadPackages() {
            fetch(\`\${API_URL}/api/packages\`)
                .then(response => response.json())
                .then(data => {
                    const list = document.getElementById('packages-list');
                    list.innerHTML = '';
                    
                    data.packages.forEach(pkg => {
                        const item = document.createElement('div');
                        item.style.cssText = "background: #f8f9fa; padding: 15px; border-radius: 8px; cursor: pointer; transition: all 0.3s ease;";
                        item.innerHTML = \`📦 \${pkg}\`;
                        item.onmouseover = e => { e.target.style.background = '#e9ecef'; };
                        item.onmouseout = e => { e.target.style.background = '#f8f9fa'; };
                        list.appendChild(item);
                    });
                })
                .catch(err => console.error('Ошибка:', err));
        }

        function showAllAnswers() {
            alert('Ответы показаны всем игрокам!');
        }

        function hideAllAnswers() {
            alert('Все ответы скрыты.');
        }

        window.onload = loadPackages;
    </script>
</body>
</html>`;
    }

    /**
     * Получение HTML страницы для игрока
     */
    _getPlayerPageHTML(playerName) {
        return `
<!DOCTYPE html>
<html>
<head>
    <title>Своя Игра - Игрок: ${playerName}</title>
    <style>
        body { font-family: Arial, sans-serif; margin: 0; padding: 20px; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); min-height: 100vh; }
        .container { max-width: 1200px; margin: 0 auto; }
        header { text-align: center; color: white; margin-bottom: 30px; }
        h1 { font-size: 2.5em; text-shadow: 2px 2px 4px rgba(0,0,0,0.3); }
    </style>
</head>
<body>
    <div class="container">
        <header>
            <h1>🎮 Своя Игра - ${playerName}</h1>
        </header>

        <div id="questions-container"></div>
    </div>

    <script>
        const API_URL = 'http://${this.host}:${this.port}';
        
        // Получаем категорию из URL или используем первую доступную
        let currentCategory = window.location.search.includes('category=') ? 
            new URLSearchParams(window.location.search).get('category') : '';

        async function loadQuestions() {
            if (!currentCategory) {
                try {
                    const response = await fetch(\`\${API_URL}/api/categories\`);
                    const data = await response.json();
                    currentCategory = data.categories[0]?.name || '';
                    
                    // Перезагружаем страницу с выбранной категорией
                    window.location.href = \`\${API_URL}/player.html?category=\${encodeURIComponent(currentCategory)}\`;
                } catch (error) {
                    console.error('Ошибка:', error);
                }
            } else {
                try {
                    const response = await fetch(\`\${API_URL}/api/questions?category=\${encodeURIComponent(currentCategory)}\`);
                    
                    if (!response.ok) throw new Error('Ошибка загрузки');

                    const data = await response.json();
                    
                    document.getElementById('questions-container').style.display = 'block';
                    
                    data.questions.forEach((question, index) => {
                        const card = document.createElement('div');
                        card.style.cssText = "background: white; border-radius: 10px; padding: 20px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); margin-bottom: 15px;";
                        
                        let mediaHtml = '';
                        if (question.media) {
                            mediaHtml = \`<div class="media-container" style="margin-top: 10px; border-radius: 8px; overflow: hidden;"><img src="\${question.media.url}" alt="Медиа" style="max-width: 100%; max-height: 300px;"></div>\`;
                        }

                        card.innerHTML = \`
                            <div class="question-number" style="background: #667eea; color: white; padding: 5px 15px; border-radius: 20px; display: inline-block; margin-bottom: 10px; font-weight: bold;">Вопрос \${index + 1}</div>
                            <div class="question-text" style="font-size: 1.3em; color: #333; line-height: 1.6;">\${question.text}</div>
                            \${mediaHtml}
                        \`;

                        document.getElementById('questions-container').appendChild(card);
                    });
                } catch (error) {
                    console.error('Ошибка:', error);
                    document.querySelector('header h1')?.innerHTML = '❌ Ошибка загрузки вопросов';
                }
            }
        }

        window.onload = loadQuestions;
    </script>
</body>
</html>`;
    }

    /**
     * Список доступных пакетов
     */
    async _listPackages(res) {
        try {
            const packages = [];
            
            if (this.parser && this.parser.zipContent) {
                // Извлекаем имена файлов из ZIP-контента
                const fileNames = this._extractZipFileNames(this.parser.zipContent);
                
                for (const fileName of fileNames) {
                    if (fileName.endsWith('.siq')) {
                        packages.push(fileName.replace('.siq', ''));
                    }
                }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ packages: packages.sort() }));
        } catch (error) {
            console.error('Ошибка при получении списка пакетов:', error);
            res.writeHead(500);
            res.end(JSON.stringify({ error: error.message }));
        }
    }

    /**
     * Извлечение имен файлов из ZIP-контента
     */
    _extractZipFileNames(zipContent) {
        const fileNames = [];
        let offset = 0;
        
        while (offset < zipContent.length - 30) {
            if (zipContent.charCodeAt(offset) !== 0x50 || 
                zipContent.charCodeAt(offset + 1) !== 0x4B ||
                zipContent.charCodeAt(offset + 2) !== 0x03 ||
                zipContent.charCodeAt(offset + 3) !== 0x04) {
                offset++;
                continue;
            }

            const fileNameStart = offset + 30;
            let fileNameEnd = fileNameStart;
            
            while (fileNameEnd < zipContent.length && 
                   zipContent.charCodeAt(fileNameEnd) !== 0x00) {
                fileNameEnd++;
            }

            const fileName = this._decodeFileName(zipContent.slice(fileNameStart, fileNameEnd));
            fileNames.push(fileName);
            
            offset = fileNameEnd + 1;
        }

        return fileNames;
    }

    /**
     * Декодирует имя файла из ZIP
     */
    _decodeFileName(encodedName) {
        if (encodedName.charCodeAt(0) === 0x75 && 
            encodedName.charCodeAt(1) === 0x73 && 
            encodedName.charCodeAt(2) === 0x69) {
            return this._utf8Decode(encodedName.slice(3));
        } else {
            return this._cp437Decode(encodedName);
        }
    }

    /**
     * Декодирует строку в UTF-8
     */
    _utf8Decode(str) {
        try {
            const buffer = Buffer.from(str, 'latin1');
            return buffer.toString('utf8');
        } catch (e) {
            return str;
        }
    }

    /**
     * Декодирует строку в CP437
     */
    _cp437Decode(str) {
        const cp437 = {};
        for (let i = 0; i < 256; i++) {
            if (i >= 32 && i <= 126) {
                cp437[i] = String.fromCharCode(i);
            } else if (i === 0 || i === 1) {
                cp437[i] = i === 0 ? '\n' : '\r';
            } else {
                const specialChars = '¡¢£¤¥¦§¨©«¬®¯°±²³´µ¶·¸¹º»¼½¾¿ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖ×ØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõö÷øùúûüýþÿ';
                cp437[i] = specialChars[i - 32] || String.fromCharCode(i);
            }
        }

        return str.replace(/./g, char => {
            const code = char.charCodeAt(0);
            return cp437[code] || char;
        });
    }

    /**
     * Обслуживание медиа-файла с поддержкой Range
     */
    _serveMediaFile(req, res) {
        const urlPath = req.url.replace('/media/', '');
        
        // Находим файл в архиве
        const fileData = this.parser?.getFileByUrl(urlPath);
        
        if (!fileData) {
            res.writeHead(404);
            res.end('Файл не найден');
            return;
        }

        try {
            // Читаем файл из архива
            const fileContent = this.parser._extractFileFromZip(fileData.path, this.parser.zipContent);
            
            // Определяем тип файла по расширению
            const ext = path.extname(urlPath).toLowerCase();
            let contentType = 'application/octet-stream';
            
            switch (ext) {
                case '.jpg':
                case '.jpeg':
                    contentType = 'image/jpeg';
                    break;
                case '.png':
                    contentType = 'image/png';
                    break;
                case '.gif':
                    contentType = 'image/gif';
                    break;
                case '.mp4':
                    contentType = 'video/mp4';
                    break;
                case '.avi':
                    contentType = 'video/x-msvideo';
                    break;
                case '.mov':
                    contentType = 'video/quicktime';
                    break;
                case '.wav':
                case '.mp3':
                case '.ogg':
                    contentType = 'audio/mpeg';
                    break;
            }

            // Проверяем Range-запрос
            const range = req.headers.range;
            
            if (range) {
                // Partial content
                const parts = range.replace(/bytes=/, '').split('-');
                const start = parseInt(parts[0]);
                const end = parts[1] ? parseInt(parts[1]) : fileContent.length - 1;
                
                const chunk = fileContent.slice(start, end + 1);
                const contentLength = end - start + 1;

                res.writeHead(206, {
                    'Content-Type': contentType,
                    'Content-Range': `bytes ${start}-${end}/${fileContent.length}`,
                    'Content-Length': contentLength,
                    'Accept-Ranges': 'bytes'
                });
                res.end(chunk);
            } else {
                // Full content
                res.writeHead(200, {
                    'Content-Type': contentType,
                    'Content-Length': fileContent.length
                });
                res.end(fileContent);
            }
        } catch (error) {
            console.error('Ошибка при обслуживании медиа-файла:', error);
            res.writeHead(500);
            res.end('Ошибка чтения файла');
        }
    }

    /**
     * Запуск сервера
     */
    start() {
        this.httpServer.listen(this.port, this.host, () => {
            console.log(`Сервер запущен на http://${this.host}:${this.port}`);
            console.log('Ведущий: http://127.0.0.1:' + this.port + '/host');
            console.log('Игроки: http://127.0.0.1:' + this.port + '/player.html?name=Имя_Игрока');
        });

        // Обработка ошибок сервера
        this.httpServer.on('error', (error) => {
            console.error('Ошибка сервера:', error);
        });
    }

    /**
     * Остановка сервера
     */
    stop() {
        this.httpServer.close(() => {
            console.log('Сервер остановлен');
        });
    }
}

module.exports = SIGameServer;
