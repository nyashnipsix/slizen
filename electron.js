const { app, BrowserWindow } = require('electron');
const path = require('path');

function createWindow(isHost = false) {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, 'src', 'public', 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    },
    icon: path.join(__dirname, 'assets', 'icon.ico')
  });

  if (isHost) {
    win.loadFile(path.join(__dirname, 'src', 'public', 'host.html'));
  } else {
    // Для игроков - открываем страницу без preload для безопасности
    win.loadURL('file://' + __dirname + '/src/public/player.html');
  }

  win.on('closed', () => {
    // Обработка закрытия окна
  });
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Обработка UDP-обнаружения комнат (упрощённая реализация)
const net = require('net');

function broadcastRoomDiscovery(roomName, port, packageName, playerCount) {
  const udpSocket = new net.Socket();
  
  const message = Buffer.from(
    `SIGAME_ROOM:${roomName}:${port}:${packageName}:${playerCount}`,
    'utf8'
  );

  udpSocket.bind(() => {
    // Отправляем UDP-пакеты в локальную сеть (224.0.0.1 - multicast)
    udpSocket.send(message, '224.0.0.1', 3000);
    
    udpSocket.unref(); // Закрыть сокет после отправки
  });
}

// Пример использования:
// broadcastRoomDiscovery('MyGame', 3000, 'test.siq', 2);
