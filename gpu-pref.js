// 「Computer Science スタイルの WebGPU 背景」を、設定でオフにできる(オフのときは、軽い CSS の背景になる)。このブラウザに保存する。
const KEY = 'neonGpu';
export const gpuOff = () => { try { return localStorage.getItem(KEY) === 'off'; } catch { return false; } };
export const setGpuOff = off => { try { localStorage.setItem(KEY, off ? 'off' : 'on'); } catch { /* 無視 */ } };
