// 生成 CRLF 的启动器 cmd（Write 工具产 LF 会闪退，见工作区铁律）
const fs = require('fs');
const path = require('path');
const lines = [
  '@echo off',
  'rem AntiPeek launcher (ASCII only, CRLF)',
  'start "" "%~dp0node_modules\\electron\\dist\\electron.exe" "%~dp0."',
];
fs.writeFileSync(path.join(__dirname, '..', '启动防窥卫士.cmd'), lines.join('\r\n') + '\r\n', 'ascii');
console.log('launcher written');
