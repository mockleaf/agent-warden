const { app, BrowserWindow, Tray, Menu, dialog, nativeImage, nativeTheme, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mainWindow = null;
let tray = null;
let trayTimer = null;
let serverInstance = null;
let firewallInstance = null;
let activePort = 4789;
let serverReady = false;
let pendingShowWindow = false;
let isQuitting = false;

/**
 * 生成 16x16 翡翠绿盾牌位图图标，兼容 Windows / Linux 任务栏托盘与 macOS 顶部菜单栏
 */
function buildShieldTrayIcon() {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4, 0);

  for (let y = 2; y <= 13; y++) {
    const halfWidth = y <= 7 ? 5 : Math.max(1, 14 - y);
    for (let x = 8 - halfWidth; x <= 7 + halfWidth; x++) {
      const offset = (y * size + x) * 4;
      // BGRA 像素排列（#10b981 翡翠绿）
      buf[offset] = 0x81;
      buf[offset + 1] = 0xb9;
      buf[offset + 2] = 0x10;
      buf[offset + 3] = 0xff;
    }
  }

  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

/**
 * 启动内嵌本地守护后端，并订阅防火墙事件以便后台驻留时毫秒级弹出审批窗口
 */
async function bootEmbeddedServer() {
  const projectRoot = path.resolve(__dirname, '..');
  const unpackedRoot = projectRoot.replace(`app.asar`, `app.asar.unpacked`);
  const serverRoot = fs.existsSync(path.join(unpackedRoot, 'dist-server')) ? unpackedRoot : projectRoot;
  const serverModulePath = path.join(serverRoot, 'dist-server', 'server', 'WardenServer.js');
  const fwModulePath = path.join(serverRoot, 'dist-server', 'server', 'services', 'FirewallService.js');

  const { WardenServer } = await import(pathToFileURL(serverModulePath).href);
  const { FirewallService } = await import(pathToFileURL(fwModulePath).href);

  firewallInstance = new FirewallService();
  serverInstance = new WardenServer(projectRoot, undefined, firewallInstance);
  activePort = await serverInstance.start(4789, true, true);
}

/**
 * 显示并聚焦主窗口（若用户已按 Cmd+W 关掉主窗口仅留菜单栏图标，则立即重建窗口并前置）
 */
function showMainWindow() {
  if (!app.isReady() || !serverReady) {
    pendingShowWindow = true;
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
  }
  if (process.platform === 'darwin' && app.focus) {
    app.focus({ steal: true });
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.focus();
  }
}

/**
 * 创建原生桌面窗口（Mac 沉浸式圆角标题栏风格）
 */
function createMainWindow() {
  const appIconPath = path.join(__dirname, 'icon.png');
  if (process.platform === 'darwin' && app.dock && fs.existsSync(appIconPath)) {
    app.dock.setIcon(appIconPath);
  }

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'Agent Warden',
    icon: fs.existsSync(appIconPath) ? appIconPath : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0a0a' : '#fafafa',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 18, y: 22 },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // 同步 macOS 原生全屏状态给页面根节点，确保窗口化时避让红黄绿按钮、全屏时自动取消左侧留白铺满全屏
  const syncFullscreenAttr = (isFull) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents
      .executeJavaScript(
        `document.documentElement.dataset.macFullscreen = ${isFull ? "'true'" : "'false'"};window.dispatchEvent(new Event('warden-fullscreen-change'));`
      )
      .catch(() => {});
  };
  mainWindow.on('enter-full-screen', () => syncFullscreenAttr(true));
  mainWindow.on('leave-full-screen', () => syncFullscreenAttr(false));
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      syncFullscreenAttr(mainWindow.isFullScreen());
    }
  });

  const allowedOrigin = `http://127.0.0.1:${activePort}`;
  mainWindow.loadURL(allowedOrigin);

  // 严格按解析后的 URL.origin 比对跳转源，杜绝同前缀域名绕过（如 127.0.0.1:4789.evil.com）
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    let isSameOrigin = false;
    try {
      isSameOrigin = new URL(navigationUrl).origin === allowedOrigin;
    } catch {
      isSameOrigin = false;
    }

    if (!isSameOrigin) {
      event.preventDefault();
      try {
        const parsed = new URL(navigationUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          shell.openExternal(navigationUrl);
        }
      } catch {
        // 忽略非法 URL
      }
    }
  });

  // 严格限制仅允许打开 http / https 外部网页链接，拦截未知协议调用
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(url);
      }
    } catch {
      // 忽略非法 URL
    }
    return { action: 'deny' };
  });

  // Windows / Linux 点右上角关闭按钮时最小化隐藏到系统托盘继续后台防闯祸，仅通过托盘菜单“退出”才彻底关闭
  mainWindow.on('close', (event) => {
    if (!isQuitting && tray && process.platform !== 'darwin') {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * 创建顶部菜单栏 / 系统托盘常驻小图标，实时展示累计估算花费并在拦截发生时立即唤起窗口
 */
function createMenuBarTray() {
  tray = new Tray(buildShieldTrayIcon());
  if (process.platform === 'darwin') {
    tray.setTitle(' Warden');
  }
  tray.setToolTip('Agent Warden — 本地 AI 账单雷达与安全防火墙');

  // Windows / Linux 单击或双击右下角托盘盾牌图标立即恢复主窗口
  tray.on('click', () => {
    if (process.platform !== 'darwin') {
      showMainWindow();
    }
  });
  tray.on('double-click', showMainWindow);

  const supportsLoginItem = process.platform === 'darwin' || process.platform === 'win32';

  const refreshTrayStats = async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${activePort}/api/snapshot`);
      if (!res.ok) return;
      const snap = await res.json();
      const pendingCount = (snap.interceptEvents || []).filter((e) => e.status === 'pending').length;

      if (process.platform === 'darwin') {
        const prefix = pendingCount > 0 ? ` ⚠️(${pendingCount})` : '';
        tray.setTitle(`${prefix} $${snap.totals.estimatedCostUsd.toFixed(2)}`);
      }
      tray.setToolTip(
        `Agent Warden · est. $${snap.totals.estimatedCostUsd.toFixed(2)} (cache saved $${snap.totals.cacheSavedUsd.toFixed(2)})`
      );

      const loginSettings =
        supportsLoginItem && app.isPackaged
          ? app.getLoginItemSettings({ args: ['--hidden'] })
          : { openAtLogin: false };

      const menuTemplate = [
        {
          label: `已扫描 ${snap.totals.sessionCount} 个会话 · 缓存省 $${snap.totals.cacheSavedUsd.toFixed(2)}`,
          enabled: false,
        },
        { type: 'separator' },
        { label: '打开 Agent Warden 控制台', click: showMainWindow },
      ];

      if (supportsLoginItem) {
        menuTemplate.push({
          label: '开机自动启动守护',
          type: 'checkbox',
          checked: Boolean(loginSettings.openAtLogin),
          enabled: app.isPackaged,
          click: (menuItem) => {
            app.setLoginItemSettings({
              openAtLogin: menuItem.checked,
              openAsHidden: true,
              args: ['--hidden'],
            });
          },
        });
      }

      menuTemplate.push(
        { type: 'separator' },
        {
          label: '退出 Agent Warden',
          click: () => {
            app.quit();
          },
        }
      );

      const contextMenu = Menu.buildFromTemplate(menuTemplate);
      tray.setContextMenu(contextMenu);

      if (pendingCount > 0) {
        showMainWindow();
      }
    } catch {
      // 忽略启动初期瞬时请求错误
    }
  };

  // 防火墙触发拦截或状态更新时立即响应（0ms 延迟唤起被关闭的窗口）
  if (firewallInstance) {
    firewallInstance.subscribe(() => {
      const hasPending = firewallInstance.getInterceptEvents().some((e) => e.status === 'pending');
      if (hasPending) {
        showMainWindow();
      }
      void refreshTrayStats();
    });
  }

  void refreshTrayStats();
  trayTimer = setInterval(refreshTrayStats, 15000);
}

// 只允许运行一个桌面实例，重复打开时直接唤起已有窗口，避免多实例争抢端口与运行态文件
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);

  app.whenReady().then(async () => {
    try {
      await bootEmbeddedServer();
      serverReady = true;
      createMenuBarTray();

      // 开机随系统静默自启时仅驻留顶部菜单栏/托盘，不打扰用户桌面；双击正常打开或启动期间有二次唤起请求时直接展示主窗口
      const openedHiddenOnMac =
        process.platform === 'darwin' && app.isPackaged && Boolean(app.getLoginItemSettings().wasOpenedAsHidden);
      const startedHidden = openedHiddenOnMac || process.argv.includes('--hidden');
      if (!startedHidden || pendingShowWindow) {
        pendingShowWindow = false;
        showMainWindow();
      }
    } catch (err) {
      dialog.showErrorBox(
        'Agent Warden 启动失败',
        err && err.message ? err.message : String(err)
      );
      app.quit();
      return;
    }

    app.on('activate', () => {
      showMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (!tray && process.platform !== 'darwin') {
      app.quit();
    }
  });

  // Electron 不会等待 before-quit 中的异步任务，这里先置位退出标记并关完服务再真正退出
  app.on('before-quit', (event) => {
    if (isQuitting) {
      return;
    }
    isQuitting = true;
    if (trayTimer) {
      clearInterval(trayTimer);
      trayTimer = null;
    }
    if (!serverInstance) {
      return;
    }
    event.preventDefault();
    serverInstance.stop().finally(() => app.quit());
  });
}
