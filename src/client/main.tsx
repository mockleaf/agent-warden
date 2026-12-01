import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

// 在首帧挂载前同步设置浅色/深色类名，消除主题切换白屏或黑屏闪动
try {
  const saved = localStorage.getItem('warden-theme-mode') || 'system';
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = saved === 'dark' || (saved === 'system' && prefersDark);
  document.documentElement.classList.toggle('dark', isDark);
} catch {
  // 忽略无存储权限环境
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
